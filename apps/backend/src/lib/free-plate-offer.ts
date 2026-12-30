import {
  ContainerRegistrationKeys,
  getVariantAvailability,
  Modules,
} from "@medusajs/framework/utils"

/**
 * "Selenite Plate free above ₹499" offer.
 *
 * Once the OTHER products in the cart plus delivery cross the limit, one plate
 * is free. Sessions and courses never count towards the limit, and neither does
 * the plate.
 *
 * Medusa promotions cannot express that condition, so the cart hook in
 * workflows/hooks/free-plate-offer.ts decides when the discount applies. The
 * promotion itself still supplies the on/off switch and the target product:
 *
 *  - on/off, dates: the FREE_SELENITE_PLATE promotion (admin > Promotions)
 *  - which product: that promotion's "product" target rule
 *  - the limit:     `free_above_cart_total` in the plate's product metadata
 */

export const FREE_PLATE_PROMO_CODE = "FREE_SELENITE_PLATE"
export const FREE_PLATE_LABEL = "New Year Offer"
export const FREE_PLATE_THRESHOLD_KEY = "free_above_cart_total"

/** Marks the plate this offer added, as opposed to one the customer added. */
export const FREE_PLATE_LINE_KEY = "is_free_plate_offer"

/** `is_auto_gift` makes the storefront show "FREE GIFT" and lock the quantity. */
export const FREE_PLATE_LINE_METADATA = {
  is_auto_gift: true,
  [FREE_PLATE_LINE_KEY]: true,
}

/** Tells the cart hook that the plate is being added by the offer right now. */
export const FREE_PLATE_AUTO_ADD_KEY = "free_plate_auto_add"

const DIGITAL_VALUES = ["session", "booking", "course"]
const COURSE_CATEGORIES = ["course", "courses"]

export type FreePlateOffer = {
  promotionId: string
  productId: string
  /** null when the plate cannot be added automatically (unpublished, sold out). */
  variantId: string | null
  shippingProfileId: string | null
  threshold: number
}

export type FreePlatePlan = {
  eligible: boolean
  /** Other products + delivery, after discounts, tax included. */
  qualifyingTotal: number
  /** The line that gets one unit free, with the pre-tax amount to take off. */
  free: { itemId: string; amount: number } | null
  /** Automatically added plates that should no longer be in the cart. */
  removeItemIds: string[]
  /** An automatically added plate whose quantity is not 1. */
  resizeItemId: string | null
  /** The cart qualifies but has no plate yet. */
  shouldAddPlate: boolean
}

export const FREE_PLATE_CART_FIELDS = [
  "id",
  "completed_at",
  "sales_channel_id",
  "total",
  "items.*",
  "items.adjustments.*",
  "items.tax_lines.*",
  "items.product.id",
  "items.product.metadata",
  "items.product.type.value",
  "items.product.tags.value",
  "items.product.categories.handle",
  "items.product.shipping_profile.id",
  "shipping_methods.*",
  "shipping_methods.adjustments.*",
  "shipping_methods.tax_lines.*",
]

const isTrue = (value: unknown) => value === true || value === "true"

const roundMoney = (value: number) => Math.round(value * 100) / 100

export function isAutoAddedPlate(item: any): boolean {
  return isTrue(item?.metadata?.[FREE_PLATE_LINE_KEY])
}

/**
 * Sessions and courses. Same signals as the storefront's isDigitalOnlyCart: if
 * one of these earned a plate, a cart that needs no delivery would suddenly ask
 * for an address and a delivery charge.
 */
export function isDigitalItem(item: any): boolean {
  const product = item?.product
  const type = String(product?.type?.value ?? item?.product_type ?? "").toLowerCase()
  const tags = (product?.tags ?? []).map((t: any) => String(t?.value ?? "").toLowerCase())
  const categories = (product?.categories ?? []).map((cat: any) => cat?.handle)

  return (
    item?.requires_shipping === false ||
    DIGITAL_VALUES.includes(type) ||
    tags.some((t: string) => DIGITAL_VALUES.includes(t)) ||
    categories.some((handle: string) => COURSE_CATEGORIES.includes(handle)) ||
    isTrue(product?.metadata?.is_service) ||
    isTrue(product?.metadata?.is_course) ||
    product?.metadata?.drive_folder_id != null ||
    isTrue(item?.metadata?.is_booking) ||
    isTrue(item?.metadata?.is_session)
  )
}

/**
 * Pre-tax price of one unit after any other promotion on the line.
 *
 * Adjustments are stored pre-tax because that is what Medusa's own promotions
 * do here, and the invoice and order emails scale them back up by the GST rate.
 */
function preTaxUnitPrice(item: any): number {
  const quantity = Number(item.quantity) || 1
  const taxRate = (item.tax_lines ?? []).reduce(
    (sum: number, line: any) => sum + Number(line.rate ?? 0),
    0
  )
  const otherDiscounts = (item.adjustments ?? [])
    .filter((a: any) => a.code !== FREE_PLATE_PROMO_CODE)
    .reduce((sum: number, a: any) => {
      const amount = Number(a.amount ?? 0)
      return sum + (a.is_tax_inclusive ? amount / (1 + taxRate / 100) : amount)
    }, 0)

  return Math.max(0, (Number(item.subtotal ?? 0) - otherDiscounts) / quantity)
}

/**
 * Decides what the cart should look like. The result depends only on what is in
 * the cart, never on the order things were added:
 *
 *  - limit crossed, customer added a plate: one unit of theirs is free
 *  - limit crossed, no plate:               one is added for them, free, unless
 *                                           it could block the order (see below)
 *  - limit not crossed:                     their own plate is full price, and
 *                                           an automatically added one goes away
 */
export function planFreePlate(cart: any, offer: FreePlateOffer | null): FreePlatePlan {
  const items: any[] = cart?.items ?? []
  const autoPlates = items.filter(isAutoAddedPlate)

  const plan: FreePlatePlan = {
    eligible: false,
    qualifyingTotal: 0,
    free: null,
    removeItemIds: autoPlates.map((i) => i.id),
    resizeItemId: null,
    shouldAddPlate: false,
  }

  if (!offer) {
    return plan
  }

  const qualifyingItems = items.filter(
    (i) => i.product_id !== offer.productId && !isAutoAddedPlate(i) && !isDigitalItem(i)
  )
  const productsTotal = qualifyingItems.reduce((sum, i) => sum + Number(i.total ?? 0), 0)

  const deliveryTotal = (cart.shipping_methods ?? []).reduce(
    (sum: number, m: any) => sum + Math.max(0, Number(m.total ?? m.amount ?? 0)),
    0
  )

  plan.qualifyingTotal = roundMoney(productsTotal + deliveryTotal)
  // Delivery only tops up a cart that already has another product in it.
  plan.eligible = productsTotal > 0 && plan.qualifyingTotal > offer.threshold

  if (!plan.eligible) {
    return plan
  }

  const ownPlate = items.find(
    (i) => i.product_id === offer.productId && !isAutoAddedPlate(i)
  )
  if (ownPlate) {
    plan.free = { itemId: ownPlate.id, amount: preTaxUnitPrice(ownPlate) }
    return plan
  }

  // Medusa refuses to place an order, after the customer has paid, when an item is
  // sold out or its shipping profile is not covered by the chosen delivery. A gift
  // must never cause that, so it is only given when neither can happen.
  const canAutoAdd =
    offer.variantId != null &&
    offer.shippingProfileId != null &&
    qualifyingItems.some((i) => i.product?.shipping_profile?.id === offer.shippingProfileId)
  if (!canAutoAdd) {
    return plan
  }

  const autoPlate = autoPlates.find((i) => i.product_id === offer.productId)
  if (autoPlate) {
    plan.free = { itemId: autoPlate.id, amount: preTaxUnitPrice(autoPlate) }
    plan.removeItemIds = plan.removeItemIds.filter((id) => id !== autoPlate.id)
    // Two simultaneous cart updates can each add a plate, which Medusa merges
    // into one line of 2. Only one is ever free, so bring it back to 1.
    plan.resizeItemId = Number(autoPlate.quantity) === 1 ? null : autoPlate.id
    return plan
  }

  plan.shouldAddPlate = true
  return plan
}

/** The running offer, or null when it is off, expired or not set up. */
export async function getFreePlateOffer(
  container: any,
  salesChannelId: string | null
): Promise<FreePlateOffer | null> {
  const promotionModule = container.resolve(Modules.PROMOTION) as any

  const [promotion] = await promotionModule.listActivePromotions(
    { code: FREE_PLATE_PROMO_CODE },
    {
      relations: [
        "application_method",
        "application_method.target_rules",
        "application_method.target_rules.values",
        "campaign",
        "campaign.budget",
      ],
    }
  )

  if (!promotion) {
    return null
  }

  // Medusa rejects the order at checkout once a usage limit is exceeded, so the
  // offer has to stop as soon as the limit is reached.
  const budget = promotion.campaign?.budget
  const limitReached =
    (promotion.limit != null && Number(promotion.used ?? 0) >= Number(promotion.limit)) ||
    (budget?.limit != null && Number(budget.used ?? 0) >= Number(budget.limit))
  if (limitReached) {
    return null
  }

  const productRule = (promotion.application_method?.target_rules ?? []).find(
    (r: any) => r.attribute === "items.product.id"
  )
  const productId = productRule?.values?.[0]?.value
  if (!productId) {
    return null
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: products } = await query.graph({
    entity: "product",
    fields: [
      "id",
      "status",
      "metadata",
      "shipping_profile.id",
      "variants.id",
      "variants.manage_inventory",
      "variants.allow_backorder",
    ],
    filters: { id: productId },
  })
  const product = products?.[0]
  const rawThreshold = product?.metadata?.[FREE_PLATE_THRESHOLD_KEY]
  const threshold = Number(rawThreshold)

  // A missing or mistyped limit must not turn into "free for everyone".
  if (!product || rawThreshold == null || rawThreshold === "" || !(threshold > 0)) {
    return null
  }

  const variant = product.status === "published" ? product.variants?.[0] : null
  const available = variant && (await isInStock(query, variant, salesChannelId))

  return {
    promotionId: promotion.id,
    productId,
    variantId: available ? variant.id : null,
    shippingProfileId: product.shipping_profile?.id ?? null,
    threshold,
  }
}

async function isInStock(query: any, variant: any, salesChannelId: string | null) {
  if (!variant.manage_inventory || variant.allow_backorder) {
    return true
  }
  if (!salesChannelId) {
    return false
  }
  const stock = await getVariantAvailability(query, {
    variant_ids: [variant.id],
    sales_channel_id: salesChannelId,
  })
  return Number(stock[variant.id]?.availability ?? 0) >= 1
}

export async function getFreePlateCart(container: any, cartId: string): Promise<any | null> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: carts } = await query.graph({
    entity: "cart",
    fields: FREE_PLATE_CART_FIELDS,
    filters: { id: cartId },
  })

  return carts?.[0] ?? null
}
