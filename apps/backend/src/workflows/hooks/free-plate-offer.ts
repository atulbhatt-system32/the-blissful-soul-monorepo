import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  PromotionActions,
} from "@medusajs/framework/utils"
import { StepResponse } from "@medusajs/framework/workflows-sdk"
import {
  refreshCartItemsWorkflow,
  updateCartPromotionsWorkflow,
} from "@medusajs/medusa/core-flows"
import {
  FREE_PLATE_AUTO_ADD_KEY,
  FREE_PLATE_LABEL,
  FREE_PLATE_PROMO_CODE,
  getFreePlateCart,
  getFreePlateOffer,
  isAutoAddedPlate,
  planFreePlate,
} from "../../lib/free-plate-offer"

type Undo = {
  adjustmentIds: string[]
  removedItemIds: string[]
}

/**
 * Prices the free plate. Medusa runs this on every cart change, after its own
 * promotions and right before it works out the amount to pay, so the plate is
 * already free (or full price again) in the same request, not a moment later.
 *
 * Adding a missing plate happens in subscribers/free-plate-auto-add.ts, because
 * the cart is locked while this runs.
 */
refreshCartItemsWorkflow.hooks.beforeRefreshingPaymentCollection(
  async ({ input }, { container }) => {
    const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
    const undo: Undo = { adjustmentIds: [], removedItemIds: [] }

    try {
      const cart = await getFreePlateCart(container, input.cart_id)
      if (!cart || cart.completed_at) {
        return new StepResponse(undefined, undo)
      }

      const cartModule = container.resolve(Modules.CART) as any
      const offer = await getFreePlateOffer(container, cart.sales_channel_id)
      const plan = planFreePlate(cart, offer)

      if (plan.removeItemIds.length) {
        await cartModule.softDeleteLineItems(plan.removeItemIds)
        undo.removedItemIds = plan.removeItemIds
      }

      // Medusa clears this offer's discount before each run. It is only still
      // here if someone typed the promotion code in, so it is not trusted.
      const staleIds = (cart.items ?? [])
        .flatMap((i: any) => i.adjustments ?? [])
        .filter((a: any) => a.code === FREE_PLATE_PROMO_CODE)
        .map((a: any) => a.id)
      if (staleIds.length) {
        await cartModule.softDeleteLineItemAdjustments(staleIds)
      }

      if (plan.resizeItemId) {
        await cartModule.updateLineItems(plan.resizeItemId, { quantity: 1 })
      }

      if (offer && plan.free && plan.free.amount > 0) {
        const created = await cartModule.addLineItemAdjustments([
          {
            item_id: plan.free.itemId,
            code: FREE_PLATE_PROMO_CODE,
            description: FREE_PLATE_LABEL,
            promotion_id: offer.promotionId,
            amount: plan.free.amount,
            is_tax_inclusive: false,
          },
        ])
        undo.adjustmentIds = [created].flat().map((a: any) => a.id)
      }
    } catch (error: any) {
      // An offer problem must never stop customers from using their cart.
      logger.error(`[free-plate] Could not apply the offer to ${input.cart_id}: ${error.message}`)

      // Nor may anyone pay for a plate they did not add. If it is being added
      // right now, failing here undoes that. Otherwise take it out of the cart.
      if (input.additional_data?.[FREE_PLATE_AUTO_ADD_KEY]) {
        throw error
      }
      undo.removedItemIds = await removeAutoPlates(container, input.cart_id)
    }

    return new StepResponse(undefined, undo)
  },
  async (undo: Undo | undefined, { container }) => {
    if (!undo) {
      return
    }
    const cartModule = container.resolve(Modules.CART) as any
    if (undo.adjustmentIds.length) {
      await cartModule.softDeleteLineItemAdjustments(undo.adjustmentIds)
    }
    if (undo.removedItemIds.length) {
      await cartModule.restoreLineItems(undo.removedItemIds)
    }
  }
)

async function removeAutoPlates(container: any, cartId: string): Promise<string[]> {
  const cartModule = container.resolve(Modules.CART)
  const items = await cartModule.listLineItems({ cart_id: cartId })
  const ids = items.filter(isAutoAddedPlate).map((i: any) => i.id)
  if (ids.length) {
    await cartModule.softDeleteLineItems(ids)
  }
  return ids
}

/**
 * The code is not a coupon. POST /store/carts/:id/promotions skips the hook
 * above, so without this anyone sending the code there would get a free plate.
 */
updateCartPromotionsWorkflow.hooks.validate(async ({ input }) => {
  const isAdding = (input.action ?? PromotionActions.ADD) === PromotionActions.ADD

  if (isAdding && input.promo_codes?.includes(FREE_PLATE_PROMO_CODE)) {
    throw new MedusaError(
      MedusaError.Types.INVALID_DATA,
      `The promotion code ${FREE_PLATE_PROMO_CODE} is invalid`
    )
  }
})
