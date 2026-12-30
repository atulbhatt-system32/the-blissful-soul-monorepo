import { type SubscriberArgs, type SubscriberConfig } from "@medusajs/medusa"
import { addToCartWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  FREE_PLATE_AUTO_ADD_KEY,
  FREE_PLATE_LINE_METADATA,
  getFreePlateCart,
  getFreePlateOffer,
  planFreePlate,
} from "../lib/free-plate-offer"

/**
 * Adds the free Selenite Plate once a cart qualifies and has no plate yet.
 *
 * It is added at its normal price and made free by the cart hook in
 * workflows/hooks/free-plate-offer.ts, which also removes it again if the cart
 * stops qualifying. That keeps the normal price visible, struck through.
 */
export default async function freePlateAutoAdd({
  event: { data },
  container,
}: SubscriberArgs<{ id: string }>) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  try {
    const cart = await getFreePlateCart(container, data.id)
    if (!cart || cart.completed_at) return

    const offer = await getFreePlateOffer(container, cart.sales_channel_id)
    if (!offer?.variantId) return

    const plan = planFreePlate(cart, offer)
    if (!plan.shouldAddPlate) return

    await addToCartWorkflow(container).run({
      input: {
        cart_id: cart.id,
        items: [
          {
            variant_id: offer.variantId,
            quantity: 1,
            metadata: { ...FREE_PLATE_LINE_METADATA },
          },
        ],
        additional_data: { [FREE_PLATE_AUTO_ADD_KEY]: true },
      },
    })

    logger.info(
      `[free-plate] Added a free plate to ${cart.id} (${plan.qualifyingTotal} > ${offer.threshold})`
    )
  } catch (error: any) {
    // The cart still works, just without the gift.
    logger.error(`[free-plate] Could not add the plate to ${data.id}: ${error.message}`)
  }
}

export const config: SubscriberConfig = {
  event: ["cart.updated", "cart.created"],
}
