"use server"

import { sdk } from "@lib/config"
import medusaError from "@lib/util/medusa-error"
import { HttpTypes } from "@medusajs/types"
import { revalidateTag } from "next/cache"
import { redirect } from "next/navigation"
import {
  getAuthHeaders,
  getCacheOptions,
  getCacheTag,
  getCartId,
  removeCartId,
  setCartId,
} from "./cookies"
import { getRegion } from "./regions"
import { getLocale } from "@lib/data/locale-actions"

/**
 * Retrieves a cart by its ID. If no ID is provided, it will use the cart ID from the cookies.
 * @param cartId - optional - The ID of the cart to retrieve.
 * @returns The cart object if found, or null if not found.
 */
export async function retrieveCart(cartId?: string, fields?: string) {
  const id = cartId || (await getCartId())
  fields ??=
    "*items, *items.adjustments, *region, *items.variant, *items.variant.product, *items.variant.product.type, *items.variant.product.tags, *items.variant.product.images, *items.metadata, +items.total, *promotions, +shipping_methods.name"

  if (!id) {
    return null
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const next = {
    ...(await getCacheOptions("carts")),
  }

  let cart = await sdk.client
    .fetch<HttpTypes.StoreCartResponse>(`/store/carts/${id}`, {
      method: "GET",
      query: {
        fields,
      },
      headers,
      next,
      cache: "force-cache",
    })
    .then(({ cart }: { cart: HttpTypes.StoreCart }) => cart)
    .catch(() => null)

  // Auto-heal negative shipping bug caused by Medusa v2 tax-inclusive promo race condition
  if (
    cart &&
    typeof (cart as any).shipping_total === "number" &&
    (cart as any).shipping_total < 0
  ) {
    await sdk.store.cart.update(id, {}, {}, headers).catch(() => null)
    const refreshed = await sdk.client
      .fetch<HttpTypes.StoreCartResponse>(`/store/carts/${id}`, {
        method: "GET",
        query: { fields },
        headers,
        cache: "no-store",
      })
      .then(({ cart }: { cart: HttpTypes.StoreCart }) => cart)
      .catch(() => null)

    // retrieveCart runs during server-component render (the (main) layout), and
    // Next.js 15 throws if revalidateTag() is called during render — which
    // crashed every page for a visitor with such a cart. Do not revalidate here:
    // just hand back the freshly fetched cart. The cache entry is refreshed by
    // the next cart mutation (all of which revalidate from server actions).
    if (refreshed) {
      cart = refreshed
    }
  }

  return cart
}

export async function getOrSetCart(countryCode: string) {
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  let cart = await retrieveCart(undefined, "id,region_id")

  const headers = {
    ...(await getAuthHeaders()),
  }

  if (!cart) {
    const locale = await getLocale()
    const cartResp = await sdk.store.cart.create(
      { region_id: region.id, locale: locale || undefined },
      {},
      headers
    )
    cart = cartResp.cart

    await setCartId(cart.id)

    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  if (cart && cart?.region_id !== region.id) {
    await sdk.store.cart.update(cart.id, { region_id: region.id }, {}, headers)
    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  return cart
}

export async function updateCart(data: HttpTypes.StoreUpdateCart) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found, please create one before updating")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.cart
    .update(cartId, data, {}, headers)
    .then(async ({ cart }: { cart: HttpTypes.StoreCart }) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)

      return cart
    })
    .catch(medusaError)
}

export async function addToCart({
  variantId,
  quantity,
  countryCode,
  metadata,
}: {
  variantId: string
  quantity: number
  countryCode: string
  metadata?: Record<string, unknown>
}) {
  if (!variantId) {
    throw new Error("Missing variant ID when adding to cart")
  }

  const cart = await getOrSetCart(countryCode)

  if (!cart) {
    throw new Error("Error retrieving or creating cart")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart
    .createLineItem(
      cart.id,
      {
        variant_id: variantId,
        quantity,
        metadata,
      },
      {},
      headers
    )
    .then(async () => {
      // Wait for async subscribers (e.g. auto-gift) to complete before
      // invalidating the cache, so the first re-render already includes the gift
      await new Promise((resolve) => setTimeout(resolve, 1000))

      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(medusaError)
}

// Used by the client to re-invalidate the cart cache after a delay so that
// async subscriber changes (e.g. auto-gifting) are picked up without a hard reload
export async function revalidateCartCache() {
  const cartCacheTag = await getCacheTag("carts")
  revalidateTag(cartCacheTag)
}

export async function updateLineItem({
  lineId,
  quantity,
}: {
  lineId: string
  quantity: number
}) {
  if (!lineId) {
    throw new Error("Missing lineItem ID when updating line item")
  }

  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("Missing cart ID when updating line item")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart
    .updateLineItem(cartId, lineId, { quantity }, {}, headers)
    .then(async () => {
      // Wait for async subscribers (e.g. auto-gift) to complete before
      // invalidating the cache, so the first re-render already includes the correct hamper
      await new Promise((resolve) => setTimeout(resolve, 1000))

      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(medusaError)
}

export async function deleteLineItem(lineId: string) {
  if (!lineId) {
    throw new Error("Missing lineItem ID when deleting line item")
  }

  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("Missing cart ID when deleting line item")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart
    .deleteLineItem(cartId, lineId, {}, headers)
    .then(async () => {
      // Wait for async subscribers (e.g. auto-gift) to complete before
      // invalidating the cache, so the first re-render already includes the correct hamper
      await new Promise((resolve) => setTimeout(resolve, 1000))

      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(medusaError)
}

export async function getCartForBookingStep() {
  const cartId = await getCartId()
  if (!cartId) return null

  const headers = { ...(await getAuthHeaders()) }

  return sdk.client
    .fetch<HttpTypes.StoreCartResponse>(`/store/carts/${cartId}`, {
      method: "GET",
      query: {
        fields:
          "*items, *items.variant, *items.variant.product, *items.variant.product.images, *items.metadata, +items.total, *region",
      },
      headers,
      cache: "no-store",
    })
    .then(({ cart }: { cart: HttpTypes.StoreCart }) => {
      // The booking page charges the item totals it reads here. A free plate has
      // its full price for a moment while it is being added, so never count it.
      cart.items?.forEach((item) => {
        if (item.metadata?.is_free_plate_offer) item.total = 0
      })
      return cart
    })
    .catch(() => null)
}

export async function setShippingMethod({
  cartId,
  shippingMethodId,
}: {
  cartId: string
  shippingMethodId: string
}) {
  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.cart
    .addShippingMethod(cartId, { option_id: shippingMethodId }, {}, headers)
    .then(async () => {
      // Re-trigger cart calculation to re-evaluate promo adjustments
      // In Medusa v2, addShippingMethod computes promo adjustments before shipping tax lines
      // are persisted, producing a negative shipping total on tax-inclusive rates.
      await sdk.store.cart.update(cartId, {}, {}, headers).catch(() => null)

      // Delivery counts towards the free plate offer, so choosing it can add a
      // gift. Wait for that subscriber, as the other cart actions here do.
      await new Promise((resolve) => setTimeout(resolve, 1000))

      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
    })
    .catch(medusaError)
}

export async function initiatePaymentSession(
  cart: HttpTypes.StoreCart,
  data: HttpTypes.StoreInitializePaymentSession
) {
  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.payment
    .initiatePaymentSession(cart, data, {}, headers)
    .then(async (resp) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
      return resp
    })
    .catch(medusaError)
}

export async function applyPromotions(codes: string[]) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.cart
    .update(cartId, { promo_codes: codes }, {}, headers)
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)

      const fulfillmentCacheTag = await getCacheTag("fulfillment")
      revalidateTag(fulfillmentCacheTag)
    })
    .catch(medusaError)
}

export async function applyGiftCard(code: string) {
  //   const cartId = getCartId()
  //   if (!cartId) return "No cartId cookie found"
  //   try {
  //     await updateCart(cartId, { gift_cards: [{ code }] }).then(() => {
  //       revalidateTag("cart")
  //     })
  //   } catch (error: any) {
  //     throw error
  //   }
}

export async function removeDiscount(code: string) {
  // const cartId = getCartId()
  // if (!cartId) return "No cartId cookie found"
  // try {
  //   await deleteDiscount(cartId, code)
  //   revalidateTag("cart")
  // } catch (error: any) {
  //   throw error
  // }
}

export async function removeGiftCard(
  codeToRemove: string,
  giftCards: any[]
  // giftCards: GiftCard[]
) {
  //   const cartId = getCartId()
  //   if (!cartId) return "No cartId cookie found"
  //   try {
  //     await updateCart(cartId, {
  //       gift_cards: [...giftCards]
  //         .filter((gc) => gc.code !== codeToRemove)
  //         .map((gc) => ({ code: gc.code })),
  //     }).then(() => {
  //       revalidateTag("cart")
  //     })
  //   } catch (error: any) {
  //     throw error
  //   }
}

export async function submitPromotionForm(
  currentState: unknown,
  formData: FormData
) {
  const code = formData.get("code") as string
  try {
    await applyPromotions([code])
  } catch (e: any) {
    return e.message
  }
}

// TODO: Pass a POJO instead of a form entity here
export async function setAddresses(currentState: unknown, formData: FormData) {
  const cartId = await getCartId()
  if (!cartId) {
    return "No existing cart found"
  }

  let updatedCart: HttpTypes.StoreCart | undefined

  try {
    if (!formData) {
      throw new Error("No form data found when setting addresses")
    }

    const data = {
      shipping_address: {
        first_name: formData.get("shipping_address.first_name"),
        last_name: formData.get("shipping_address.last_name"),
        address_1: formData.get("shipping_address.address_1"),
        address_2: "",
        company: formData.get("shipping_address.company"),
        postal_code: formData.get("shipping_address.postal_code"),
        city: formData.get("shipping_address.city"),
        country_code: formData.get("shipping_address.country_code"),
        province: formData.get("shipping_address.province"),
        phone: formData.get("shipping_address.phone"),
      },
      email: formData.get("email"),
    } as any

    const sameAsBilling = formData.get("same_as_billing")
    if (sameAsBilling === "on") data.billing_address = data.shipping_address

    if (sameAsBilling !== "on")
      data.billing_address = {
        first_name: formData.get("billing_address.first_name"),
        last_name: formData.get("billing_address.last_name"),
        address_1: formData.get("billing_address.address_1"),
        address_2: "",
        company: formData.get("billing_address.company"),
        postal_code: formData.get("billing_address.postal_code"),
        city: formData.get("billing_address.city"),
        country_code: formData.get("billing_address.country_code"),
        province: formData.get("billing_address.province"),
        phone: formData.get("billing_address.phone"),
      }
    updatedCart = await updateCart(data)
  } catch (e: any) {
    return e.message
  }

  const isDigitalOnly = formData.get("is_digital_only") === "true"
  let nextStep: string = "delivery"

  // If a shipping method is already applied (e.g. user is refining address), skip
  // re-adding it — re-calling addShippingMethod while a promo is active causes
  // Medusa to recompute discounts incorrectly, producing a negative shipping total.
  const hasExistingShippingMethod = (updatedCart?.shipping_methods?.length ?? 0) > 0

  try {
    const { shipping_options } = await listCartOptions()
    const validShippingOptions = shipping_options?.filter(
      (sm: any) => sm.service_zone?.fulfillment_set?.type !== "pickup"
    )

    if (isDigitalOnly) {
      if (validShippingOptions?.length && !hasExistingShippingMethod) {
        // For digital items, ONLY use a free shipping option — never fall back to paid shipping
        const freeOption = validShippingOptions.find(o => o.amount === 0)
        if (freeOption) {
          await setShippingMethod({ cartId, shippingMethodId: freeOption.id })
        }
        // If no free option exists, skip shipping entirely — digital products don't need delivery
      }
      nextStep = "payment"
    } else if (validShippingOptions?.length === 1) {
      if (!hasExistingShippingMethod) {
        await setShippingMethod({ cartId, shippingMethodId: validShippingOptions[0].id })
      }
      nextStep = "payment"
    }
  } catch (err: any) {
    console.error("[setAddresses] Failed to process shipping options:", err.message)
    if (isDigitalOnly) nextStep = "payment"
  }

  redirect(
    `/${formData.get("shipping_address.country_code")}/checkout?step=${nextStep}`
  )
}


/**
 * Places an order for a cart. If no cart ID is provided, it will use the cart ID from the cookies.
 * @param cartId - optional - The ID of the cart to place an order for.
 * @returns The cart object if the order was successful, or null if not.
 */
export async function placeOrder(cartId?: string) {
  const id = cartId || (await getCartId())

  if (!id) {
    throw new Error("No existing cart found when placing an order")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const cartRes = await sdk.store.cart
    .complete(id, {}, headers)
    .then(async (cartRes) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
      return cartRes
    })
    .catch(medusaError)

  if (cartRes?.type === "order") {
    const countryCode =
      cartRes.order.shipping_address?.country_code?.toLowerCase()

    const orderCacheTag = await getCacheTag("orders")
    revalidateTag(orderCacheTag)

    removeCartId()
    redirect(`/${countryCode}/order/${cartRes?.order.id}/confirmed`)
  }

  return cartRes.cart
}

/**
 * Updates the countrycode param and revalidates the regions cache
 * @param regionId
 * @param countryCode
 */
export async function updateRegion(countryCode: string, currentPath: string) {
  const cartId = await getCartId()
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  if (cartId) {
    await updateCart({ region_id: region.id })
    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  const regionCacheTag = await getCacheTag("regions")
  revalidateTag(regionCacheTag)

  const productsCacheTag = await getCacheTag("products")
  revalidateTag(productsCacheTag)

  redirect(`/${countryCode}${currentPath}`)
}

export async function listCartOptions() {
  const cartId = await getCartId()
  const headers = {
    ...(await getAuthHeaders()),
  }
  const next = {
    ...(await getCacheOptions("shippingOptions")),
  }

  return await sdk.client.fetch<{
    shipping_options: HttpTypes.StoreCartShippingOption[]
  }>("/store/shipping-options", {
    query: { 
      cart_id: cartId,
      fields: "*service_zone,*service_zone.fulfillment_set"
    },
    next,
    headers,
    cache: "force-cache",
  }).catch((err) => {
    console.error("[Medusa SDK] Error listing cart options:", err.message || err)
    return { shipping_options: [] }
  })
}

/**
 * Specialized cart creation for the booking wizard.
 */
export async function createBookingCart({
  variantId,
  email,
  firstName,
  lastName,
  phone,
  countryCode,
}: {
  variantId: string
  email: string
  firstName: string
  lastName: string
  phone: string
  countryCode: string
}) {
  const region = await getRegion(countryCode)
  if (!region) throw new Error("Region not found")

  const headers = await getAuthHeaders()

  // 1. Create a specialized cart
  const { cart } = await sdk.store.cart.create(
    { region_id: region.id, email },
    {},
    headers
  )

  // 2. Add the session item
  await sdk.store.cart.createLineItem(
    cart.id,
    { variant_id: variantId, quantity: 1 },
    {},
    headers
  )

  // 3. Update address (needed for tax/shipping calculation even if digital)
  const addressPayload = {
    first_name: firstName,
    last_name: lastName,
    phone: phone,
    address_1: "Digital Delivery",
    city: "Online",
    country_code: countryCode,
    postal_code: "000000",
  }

  const updatedCart = await sdk.store.cart.update(
    cart.id,
    {
      email: email, // Re-affirm email just in case
      shipping_address: addressPayload,
      billing_address: addressPayload,
    },
    {},
    headers
  ).then(({ cart }) => cart)

  try {
    // 4. Initiate Razorpay Payment Session
    await sdk.store.payment.initiatePaymentSession(
      updatedCart,
      { provider_id: "razorpay", data: { cart: updatedCart } } as any,
      {},
      headers
    )

    // 5. Retrieve cart again to get updated payment_collection
    return await retrieveCart(cart.id) as HttpTypes.StoreCart
  } catch (error: any) {
    console.error("Initiate Payment Session Error:", error.message || error)
    if (error.response?.data) {
      console.error("Medusa API Error Response:", JSON.stringify(error.response.data, null, 2))
    }
    throw new Error(`Payment Initialization Failed: ${error.message}`)
  }
}

/**
 * Completes a specific cart by ID.
 */
export async function completeCartAction(cartId: string) {
  const headers = await getAuthHeaders()
  
  return await sdk.store.cart
    .complete(cartId, {}, headers)
    .then(async (res) => {
      revalidateTag("orders")
      return res
    })
    .catch(medusaError)
}
