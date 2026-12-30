import mongoose from "mongoose";
import { Product } from "../models/Product.js";
import type { IOrderItem } from "../models/Order.js";

/**
 * Turns the bag a browser sent into order lines the server can stand behind.
 *
 * The browser says WHICH product, WHICH pack and HOW MANY. Everything that
 * decides money or what gets packed — name, pack, price, weight — is read from
 * the catalogue here. The price the browser sent is only compared against the
 * real one, so a customer whose bag holds an old price is told about the new
 * one instead of being charged an amount they never saw.
 */

export interface PriceChange {
  /** Position of the line in the bag that was sent. */
  index: number;
  name: string;
  price: number;
}

export type PricedBag =
  | { ok: true; lines: IOrderItem[] }
  | { ok: false; code: "ITEM_UNAVAILABLE" | "PRICE_CHANGED"; message: string; priceChanges?: PriceChange[] };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const optionsOf = (value: unknown): Record<string, string> => {
  if (value instanceof Map) return Object.fromEntries(value);
  return value && typeof value === "object" ? { ...(value as Record<string, string>) } : {};
};

async function findProduct(item: any): Promise<any> {
  const slug = text(item?.slug);
  const id = text(item?.product);
  const bySlug = slug ? await Product.findOne({ slug }) : null;
  if (bySlug) return bySlug;
  return mongoose.Types.ObjectId.isValid(id) ? Product.findById(id) : null;
}

/**
 * The pack the customer chose: by SKU, then by options, then by title. Returns
 * undefined when a pack was named that the product no longer has — never a
 * different pack in its place. A line that names no pack (a very old bag) gets
 * the default one.
 */
function findPack(variants: any[], item: any): any {
  const sku = text(item.variantSku);
  const title = text(item.variantTitle);
  const wanted = Object.entries(optionsOf(item.selectedOptions));

  if (!sku && !title && wanted.length === 0) {
    return variants.find((v) => v.isDefault) || variants[0];
  }

  return (
    (sku && variants.find((v) => v.sku === sku)) ||
    (wanted.length > 0 &&
      variants.find((v) => {
        const options = optionsOf(v.options);
        return wanted.every(([key, val]) => options[key] === val);
      })) ||
    (title && variants.find((v) => v.title === title)) ||
    undefined
  );
}

export async function priceBag(items: any[]): Promise<PricedBag> {
  const lines: IOrderItem[] = [];
  const priceChanges: PriceChange[] = [];

  for (const [index, item] of items.entries()) {
    const product = await findProduct(item);
    if (!product) {
      return {
        ok: false,
        code: "ITEM_UNAVAILABLE",
        message: `${text(item?.name) || "An item in your bag"} is no longer available. Please remove it from your bag.`,
      };
    }

    const variants: any[] = Array.isArray(product.variants) ? product.variants : [];
    const pack = product.hasVariants && variants.length > 0 ? findPack(variants, item) : null;
    if (pack === undefined) {
      return {
        ok: false,
        code: "ITEM_UNAVAILABLE",
        message: `The ${text(item.variantTitle) || "selected"} pack of ${product.name} is no longer available. Please remove it from your bag and choose another.`,
      };
    }

    const price = Number(pack ? pack.price : product.price);
    if (item.price !== undefined && !(Math.abs(Number(item.price) - price) < 0.01)) {
      priceChanges.push({ index, name: product.name, price });
    }

    const weightKg = [pack?.weightKg, product.weightKg].map(Number).find((kg) => kg > 0);

    lines.push({
      product: product._id,
      slug: product.slug,
      name: product.name,
      qty: Math.max(1, Math.floor(Number(item.qty)) || 1),
      price,
      image: pack?.image || product.images?.[0] || "",
      variantTitle: pack?.title,
      variantSku: pack?.sku,
      selectedOptions: pack ? optionsOf(pack.options) : undefined,
      serving: product.serving,
      weightKg,
    });
  }

  if (priceChanges.length > 0) {
    return {
      ok: false,
      code: "PRICE_CHANGED",
      message: "Some prices in your bag have changed. Please check the new total and place your order again.",
      priceChanges,
    };
  }

  return { ok: true, lines };
}
