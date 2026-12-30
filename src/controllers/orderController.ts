import { Request, Response } from "express";
import mongoose from "mongoose";
import { Order } from "../models/Order.js";
import type { IOrder } from "../models/Order.js";
import { User } from "../models/User.js";
import { AuthenticatedRequest } from "../middleware/authMiddleware.js";
import { ShiprocketService } from "../services/shiprocketService.js";
import { ensureShiprocketOrder } from "../services/orderFulfillment.js";
import { priceBag } from "../services/orderPricing.js";
import { sendOrderConfirmationEmail } from "../services/emailService.js";
import { getNumericSetting } from "./settingsController.js";
import { evaluateCoupon, redeemCoupon, releaseCoupon } from "./couponController.js";
import { checkForEarlierPayment } from "./paymentController.js";
import { orderWeightKg } from "../utils/shippingWeight.js";
import { isPickupEligible } from "../config/pickup.js";
import { assignOrderNumber, isOrderNumber, normalizeChannel } from "../utils/orderId.js";

// Delivery is quoted live per PIN code by Shiprocket, then waived once the
// order clears the threshold the storefront advertises ("Free delivery on
// orders above ₹3,499"). Mirrored in src/routes/checkout.tsx, but this is the
// authority on what actually gets charged — the client is never trusted for a
// shipping price.
const FREE_DELIVERY_THRESHOLD = 3499;

// Used only when Shiprocket can't be reached or quotes nothing usable. Better
// to charge a known-sane figure than to ship free by accident.
const FALLBACK_DELIVERY_CHARGE = 79;

// Delivery is charged at the live courier rate, nothing added. It is ALWAYS
// quoted at the prepaid rate — never Shiprocket's COD rate, which bundles a
// percent-of-order-value collection fee and would make the delivery line swing
// the moment a customer switched to COD. Cash-on-Delivery instead carries a
// separate, flat surcharge (`codHandlingFee`, editable in Admin Panel →
// Merchandising) that is its own line on the order, so it also still applies on
// free-delivery orders.

/**
 * The live prepaid courier rate for a destination, rounded up to whole rupees.
 * Returns the fallback if the lookup fails, the PIN is unserviceable, or the
 * response carries no rate.
 */
async function quoteDeliveryCharge(pincode: string, weightKg: number): Promise<number> {
  try {
    const quote = await ShiprocketService.checkServiceability(pincode, weightKg, false);
    const rate = Number((quote as any)?.courierRate);
    if (quote?.success && Number.isFinite(rate) && rate > 0) return Math.ceil(rate);
  } catch (error) {
    console.error("Shiprocket rate lookup failed, using fallback delivery charge:", error);
  }
  return FALLBACK_DELIVERY_CHARGE;
}

/**
 * The live COD collection-fee component Shiprocket quotes for a destination —
 * from the same cheapest-serviceable-courier lookup `quoteDeliveryCharge` uses,
 * just with `isCod=true` so the response splits out `codCharges`. This is the
 * distance-dependent figure the Admin Panel courier picker already shows
 * ("₹X freight + ₹Y COD"); quoting it live here means the handling fee tracks
 * real cost by zone instead of one flat rupee figure that undercharges far
 * zones and overcharges near ones. Falls back to the flat admin-configured
 * `codHandlingFee` setting when Shiprocket can't be reached or reports nothing
 * usable, so a lookup failure never blocks checkout.
 */
async function quoteCodHandlingFee(pincode: string, weightKg: number): Promise<number> {
  try {
    const quote = await ShiprocketService.checkServiceability(pincode, weightKg, true);
    const codCharges = Number((quote as any)?.availableCouriers?.[0]?.codCharges);
    if (quote?.success && Number.isFinite(codCharges)) return Math.max(0, Math.ceil(codCharges));
  } catch (error) {
    console.error("Shiprocket COD-fee lookup failed, using fallback handling fee:", error);
  }
  return getNumericSetting("codHandlingFee");
}

/**
 * An online order the customer hasn't paid for yet. Until it is paid it is still
 * a checkout in progress: no order number, no confirmation, nothing shipped.
 */
const isAwaitingOnlinePayment = (order: IOrder): boolean =>
  !order.isPaid &&
  !order.orderNumber &&
  order.status === "Pending" &&
  order.paymentMethod.toLowerCase().includes("razorpay");

// @desc    Create new order, or re-submit one still waiting for online payment
// @route   POST /api/v1/orders
// @access  Public / Protected
//
// Re-submitting with the same idempotencyKey after a cancelled payment updates
// that order with whatever the customer has now chosen — Cash on Delivery
// instead, a corrected address, another coupon — and confirms it if no online
// payment is left to wait for. An order that is already confirmed is returned
// untouched.
export const createOrder = async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const {
      orderItems,
      pickupLane,
      pickupSlot,
      fulfillmentMethod,
      shippingAddress,
      paymentMethod,
      guestEmail,
      couponCode: rawCouponCode,
      idempotencyKey: rawIdempotencyKey,
      channel: rawChannel,
    } = authReq.body;

    if (!orderItems || !Array.isArray(orderItems) || orderItems.length === 0) {
      res.status(400).json({ success: false, message: "No items in order" });
      return;
    }

    const channel = normalizeChannel(rawChannel);
    const idempotencyKey =
      typeof rawIdempotencyKey === "string" && rawIdempotencyKey.trim()
        ? rawIdempotencyKey.trim().slice(0, 100)
        : undefined;

    // A double-clicked "Place Order" (or a retry after a flaky response) must
    // return the order already created, never a second one billed twice.
    const existing = idempotencyKey ? await Order.findOne({ idempotencyKey }) : null;
    if (existing) {
      if (!isAwaitingOnlinePayment(existing)) {
        res.status(200).json({ success: true, message: "Order already placed", data: existing });
        return;
      }
      if (existing.user && String(existing.user) !== String(authReq.user?._id)) {
        res.status(403).json({ success: false, message: "Please sign in again to finish this order." });
        return;
      }
      const earlier = await checkForEarlierPayment(existing);
      if (earlier.paidOrder) {
        res.status(200).json({ success: true, message: "Payment received", data: earlier.paidOrder });
        return;
      }
      if (earlier.blocked) {
        res.status(409).json({ success: false, message: earlier.blocked });
        return;
      }
    }

    const wantsPickup = String(fulfillmentMethod || "").toLowerCase() === "pickup";

    // Only the ways to pay the shop really offers. Anything else would skip both
    // the online payment and the cash collection.
    const requestedMethod = String(paymentMethod || "cash").toLowerCase();
    const isPrepaid = requestedMethod.includes("razorpay");
    if (!isPrepaid && !requestedMethod.includes("cash") && !(wantsPickup && requestedMethod.includes("pickup"))) {
      res.status(400).json({ success: false, message: "Please choose how you would like to pay." });
      return;
    }
    // "Cash on Delivery" only applies to shipped orders. A pickup order paid at
    // the counter is a separate method ("Pay on Pickup") with no surcharge.
    const isCod = !isPrepaid && !wantsPickup;

    const bag = await priceBag(orderItems);
    if (!bag.ok) {
      res.status(409).json({
        success: false,
        code: bag.code,
        message: bag.message,
        priceChanges: bag.priceChanges,
      });
      return;
    }
    const itemsPrice = bag.lines.reduce((sum, line) => sum + line.price * line.qty, 0);

    // Coupon — the checkout only previews it; this is the authoritative check.
    // Re-evaluate against the real items total and reject if it stopped being
    // valid in between (expired, hit its cap, minimum not met) so the customer
    // sees it before paying rather than being silently overcharged.
    const customerEmail =
      authReq.user?.email || guestEmail || shippingAddress?.email || "";
    // The signed-in User id is the stable per-customer key for the
    // once-per-customer rule; email is only a fallback for a guest order.
    const customerKey = authReq.user?._id ? String(authReq.user._id) : "";
    let couponCode = "";
    let discountAmount = 0;
    if (rawCouponCode && String(rawCouponCode).trim()) {
      const evald = await evaluateCoupon(String(rawCouponCode), {
        itemsSubtotal: itemsPrice,
        customerKey,
        email: customerEmail,
        heldCode: existing?.couponCode,
      });
      if (!evald.valid) {
        res.status(400).json({
          success: false,
          message: `Coupon "${String(rawCouponCode).trim().toUpperCase()}" can't be applied: ${evald.reason}`,
        });
        return;
      }
      couponCode = evald.coupon.code;
      discountAmount = evald.discountAmount;
    }

    // Free delivery below is judged on the pre-discount `itemsPrice`.
    const discountedItems = Math.max(0, itemsPrice - discountAmount);
    const taxPrice = 0;

    const deliveryPincode = String(
      shippingAddress?.pincode || shippingAddress?.postalCode || ""
    ).replace(/\D/g, "");
    const deliveryCity = String(shippingAddress?.city || "");

    // Warehouse pickup is Delhi NCR only — re-check server-side, never trust the
    // client that the order qualifies. A pickup order carries no courier cost
    // and no COD surcharge, and is kept out of Shiprocket entirely.
    if (wantsPickup && !isPickupEligible({ pincode: deliveryPincode, city: deliveryCity })) {
      res.status(400).json({
        success: false,
        message: "Warehouse pickup is only available for Delhi NCR addresses.",
      });
      return;
    }

    const orderWeight = orderWeightKg(bag.lines);

    const shippingPrice = wantsPickup
      ? 0
      : itemsPrice >= FREE_DELIVERY_THRESHOLD
        ? 0
        : deliveryPincode.length === 6
          ? await quoteDeliveryCharge(deliveryPincode, orderWeight)
          : FALLBACK_DELIVERY_CHARGE;

    // COD costs more to service, so it carries a surcharge, quoted live per
    // destination so it tracks the real zone-based cost. Deliberately NOT
    // folded into shippingPrice: a free-delivery order still owes this fee.
    const codFee = isCod
      ? deliveryPincode.length === 6
        ? await quoteCodHandlingFee(deliveryPincode, orderWeight)
        : await getNumericSetting("codHandlingFee")
      : 0;

    const totalPrice = Number((discountedItems + taxPrice + shippingPrice + codFee).toFixed(2));

    const details = {
      user: authReq.user?._id,
      guestEmail: authReq.user?.email || guestEmail || shippingAddress?.email || "",
      orderItems: bag.lines,
      pickupLane: pickupLane || "riverside",
      pickupSlot: pickupSlot || "ASAP",
      fulfillmentMethod: wantsPickup ? "pickup" : "ship",
      // The customer's real address is kept even for pickup — it's useful
      // context for the team, and `fulfillmentMethod` is what flags a pickup
      // order everywhere it matters (no courier, never sent to Shiprocket).
      shippingAddress: {
        fullName: shippingAddress?.fullName || authReq.user?.name || "Customer",
        address: shippingAddress?.street || shippingAddress?.address || "",
        city: shippingAddress?.city || "",
        state: shippingAddress?.state || "",
        postalCode: shippingAddress?.pincode || shippingAddress?.postalCode || "",
        phone: shippingAddress?.phone || authReq.user?.phone || "",
        email: shippingAddress?.email || authReq.user?.email || guestEmail || "",
        country: shippingAddress?.country || "India",
      },
      paymentMethod: isPrepaid ? "Razorpay" : wantsPickup ? "Pay on Pickup" : "Cash on Delivery",
      itemsPrice,
      couponCode,
      discountAmount,
      taxPrice,
      shippingPrice,
      codFee,
      totalPrice,
      channel,
    };

    // The update only matches while the order is still waiting for payment, so
    // of two clicks at once — or a payment landing at the same moment — exactly
    // one goes on to confirm it and the other gets the finished order back.
    const order = existing
      ? await Order.findOneAndUpdate(
          {
            _id: existing._id,
            isPaid: false,
            status: "Pending",
            orderNumber: null,
            paymentMethod: existing.paymentMethod,
          },
          { $set: details },
          { new: true, runValidators: true }
        )
      : await Order.create({ ...details, status: "Pending", idempotencyKey });
    if (!order) {
      res.status(200).json({
        success: true,
        message: "Order already placed",
        data: await Order.findById(existing?._id),
      });
      return;
    }

    // Record the redemption now that the order exists. Awaited so the
    // customer's *next* order sees it, but its failure must never fail an
    // order that has already been placed — hence the swallowed catch.
    const heldCoupon = existing?.couponCode || "";
    if (heldCoupon !== couponCode) {
      const customer = { customerKey, email: customerEmail };
      try {
        if (heldCoupon) await releaseCoupon(heldCoupon, customer);
        if (couponCode) await redeemCoupon(couponCode, customer);
      } catch (err) {
        console.error(`Coupon redemption update failed for ${String(order._id)}:`, err);
      }
    }

    // Auto-update user profile phone and saved address in MongoDB.
    if (authReq.user) {
      try {
        const userDoc = await User.findById(authReq.user._id);
        if (userDoc) {
          if (shippingAddress?.phone) userDoc.phone = shippingAddress.phone;
          userDoc.address = {
            street: shippingAddress?.street || shippingAddress?.address || userDoc.address?.street || "",
            city: shippingAddress?.city || userDoc.address?.city || "",
            state: shippingAddress?.state || userDoc.address?.state || "",
            zipCode: shippingAddress?.pincode || shippingAddress?.postalCode || userDoc.address?.zipCode || "",
            country: shippingAddress?.country || userDoc.address?.country || "India",
          };
          await userDoc.save();
        }
      } catch (err) {
        console.warn("Could not auto-update user saved address:", err);
      }
    }

    // Mint the master order number now for anything that is already confirmed —
    // COD and pay-on-pickup have no later payment step. A prepaid order stays
    // unnumbered until Razorpay captures the payment (paymentController), so an
    // abandoned checkout never burns a number. Must happen before the Shiprocket
    // push below, which quotes this number as its order reference.
    if (!isPrepaid) {
      try {
        await assignOrderNumber(order, channel);
      } catch (err) {
        console.error(`Order number assignment failed for ${String(order._id)}:`, err);
      }
    }

    // Confirmation email — fire-and-forget. Sent now for any order that won't
    // have a later payment step: COD, or a pickup order paid at the counter. A
    // prepaid (Razorpay) order is still unpaid here, so its confirmation is
    // sent from paymentController once payment verifies.
    if (wantsPickup) {
      // Pickup orders never touch Shiprocket — the customer collects in person.
      if (!isPrepaid) {
        sendOrderConfirmationEmail(order).catch((err) =>
          console.error(`Order confirmation email failed for ${String(order._id)}:`, err)
        );
      }
    } else if (isCod) {
      // COD orders enter Shiprocket's "New" tab right away so the team can pick
      // a courier from the Admin Panel. Best-effort — never fail placement.
      await ensureShiprocketOrder(order);

      sendOrderConfirmationEmail(order).catch((err) =>
        console.error(`Order confirmation email failed for ${String(order._id)}:`, err)
      );
    }

    res.status(201).json({
      success: true,
      message: "Order placed successfully!",
      data: order,
    });
  } catch (error: any) {
    console.error("Order creation error:", error);
    res.status(500).json({ success: false, message: error.message || "Failed to place order" });
  }
};

// @desc    Get order history for current user
// @route   GET /api/v1/orders/my-orders
// @access  Protected
export const getMyOrders = async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user) {
      res.status(401).json({ success: false, message: "User not authenticated" });
      return;
    }

    // By account only. A phone number or email on the profile is typed in by the
    // customer and never checked, so matching on those would show one customer
    // another's name, address and orders.
    const orders = await Order.find({ user: authReq.user._id }).sort({ createdAt: -1 }).lean();

    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get order by ID
// @route   GET /api/v1/orders/:id
// @access  Protected
export const getOrderById = async (req: Request, res: Response): Promise<void> => {
  try {
    const authReq = req as AuthenticatedRequest;
    const { id } = authReq.params;
    const order = await Order.findById(id).populate("user", "name email").lean();

    if (!order) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    // Verify ownership or admin privileges. A valid login with no account behind
    // it, or an order tied to no account, is not a match for anyone but an admin.
    const isOwner = Boolean(
      authReq.user && order.user && String(order.user._id) === String(authReq.user._id)
    );
    if (!isOwner && authReq.user?.role !== "admin") {
      res.status(403).json({ success: false, message: "Not authorized to view this order" });
      return;
    }

    res.status(200).json({
      success: true,
      data: order,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get all orders (Admin)
// @route   GET /api/v1/orders
// @access  Admin
export const getAllOrders = async (req: Request, res: Response): Promise<void> => {
  try {
    const orders = await Order.find().populate("user", "name email").sort({ createdAt: -1 }).lean();
    res.status(200).json({
      success: true,
      count: orders.length,
      data: orders,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const ORDER_STATUSES = ["Pending", "Processing", "Shipped", "Completed", "Cancelled"] as const;

// @desc    Update order status and/or payment state (Admin)
// @route   PUT /api/v1/orders/:id/status
// @access  Admin
//
// Fulfilment status and payment are two independent facts and this endpoint
// keeps them that way. Moving a COD order to "Shipped" says the parcel left the
// warehouse, NOT that the customer has paid — the cash arrives on delivery.
// Callers that only want to move the status simply omit `isPaid`, and the
// stored payment record is left exactly as it was.
export const updateOrderStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { status, isPaid } = req.body;

    if (status !== undefined && !ORDER_STATUSES.includes(status)) {
      res.status(400).json({
        success: false,
        message: `Invalid status "${status}". Expected one of: ${ORDER_STATUSES.join(", ")}.`,
      });
      return;
    }

    const order = await Order.findById(id);

    if (!order) {
      res.status(404).json({ success: false, message: "Order not found" });
      return;
    }

    if (status) order.status = status;

    if (typeof isPaid === "boolean" && isPaid !== order.isPaid) {
      // A payment settled by Razorpay is the gateway's record, not a flag to be
      // flipped by hand. Reversing it here would leave the books disagreeing
      // with Razorpay while the customer's money is still captured — a refund
      // has to be issued in the Razorpay dashboard instead.
      if (!isPaid && order.paymentResult?.razorpayPaymentId) {
        res.status(400).json({
          success: false,
          message:
            "This order was paid online through Razorpay and can't be marked unpaid here. Issue a refund from the Razorpay dashboard instead.",
        });
        return;
      }

      order.isPaid = isPaid;
      order.paidAt = isPaid ? new Date() : undefined;
    }

    const updatedOrder = await order.save();

    // A prepaid order only earns its VSV number once payment is confirmed. If
    // that confirmation never arrived from Razorpay and an admin is marking it
    // paid by hand, this is that confirmation — give it its number now rather
    // than leaving it on the short Mongo id. Idempotent for orders that already
    // have one.
    if (updatedOrder.isPaid && !updatedOrder.orderNumber) {
      await assignOrderNumber(updatedOrder, normalizeChannel(updatedOrder.channel)).catch((err) =>
        console.error(`Order number assignment failed for ${String(updatedOrder._id)}:`, err)
      );

      // Such a stuck online order also never got its confirmation email or its
      // Shiprocket push (COD / pay-on-pickup orders got both at placement).
      if (String(updatedOrder.paymentMethod).toLowerCase().includes("razorpay")) {
        sendOrderConfirmationEmail(updatedOrder).catch((err) =>
          console.error(`Order confirmation email failed for ${String(updatedOrder._id)}:`, err)
        );
        await ensureShiprocketOrder(updatedOrder);
      }
    }

    res.status(200).json({
      success: true,
      data: updatedOrder,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Track order by ID (Public)
// @route   GET /api/v1/orders/track/:orderId
// @access  Public
export const trackOrderById = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderId } = req.params;
    const fields = "orderNumber status pickupLane pickupSlot totalPrice createdAt orderItems isPaid";
    let order = null;

    // Customers quote the VSV number from their confirmation; older orders (and
    // internal links) still use the Mongo id, so accept either.
    const query = String(orderId || "").trim();
    if (isOrderNumber(query)) {
      order = await Order.findOne({ orderNumber: query.toUpperCase() }).select(fields).lean();
    } else if (mongoose.Types.ObjectId.isValid(query)) {
      order = await Order.findById(query).select(fields).lean();
    }

    if (!order) {
      res.status(404).json({ success: false, message: "Order not found with the provided Tracking ID." });
      return;
    }

    res.status(200).json({
      success: true,
      data: order,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message || "Failed to track order" });
  }
};
