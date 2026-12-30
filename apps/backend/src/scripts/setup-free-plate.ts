import { ExecArgs } from "@medusajs/framework/types"
import {
  ApplicationMethodAllocation,
  ApplicationMethodTargetType,
  ApplicationMethodType,
  Modules,
  PromotionRuleOperator,
  PromotionStatus,
  PromotionType,
} from "@medusajs/framework/utils"
import {
  FREE_PLATE_PROMO_CODE,
  FREE_PLATE_THRESHOLD_KEY,
} from "../lib/free-plate-offer"

/**
 * Turns on the "Selenite Plate free above ₹499" offer.
 *
 * Creates the promotion and stores the limit on the plate's product metadata.
 * Safe to run again: an existing promotion is left as it is (including if it
 * was switched off in the admin), and the limit only changes with FREE_ABOVE.
 *
 * The production image runs this with SETUP_ONCE=1 on every start. That sets the
 * offer up the first time and then never touches it, so restarts and deploys
 * cannot undo a changed limit or bring back a deleted promotion.
 *
 *   npx medusa exec ./src/scripts/setup-free-plate.ts
 *   FREE_ABOVE=999 npx medusa exec ./src/scripts/setup-free-plate.ts
 *   DRY_RUN=1 npx medusa exec ./src/scripts/setup-free-plate.ts
 *
 * PLATE_HANDLE picks a different product. Default: the ₹599 Selenite Plate.
 */

const DEFAULT_PLATE_HANDLE = "in0013"
const DEFAULT_THRESHOLD = 499

export default async function setupFreePlate({ container }: ExecArgs) {
  const logger = container.resolve("logger")
  const productModule = container.resolve(Modules.PRODUCT)
  const promotionModule = container.resolve(Modules.PROMOTION)

  const handle = process.env.PLATE_HANDLE ?? DEFAULT_PLATE_HANDLE
  const dryRun = process.env.DRY_RUN === "1"

  const [plate] = await productModule.listProducts({ handle })
  if (!plate) {
    throw new Error(
      `No product with handle "${handle}". Set PLATE_HANDLE to the Selenite Plate's handle.`
    )
  }

  const savedThreshold = plate.metadata?.[FREE_PLATE_THRESHOLD_KEY]
  if (process.env.SETUP_ONCE === "1" && savedThreshold != null) {
    logger.info("[Free Plate] Already set up, leaving it as it is.")
    return
  }

  const threshold = Number(process.env.FREE_ABOVE ?? savedThreshold ?? DEFAULT_THRESHOLD)
  if (!Number.isFinite(threshold) || threshold <= 0) {
    throw new Error(`The limit must be a number above 0, got "${process.env.FREE_ABOVE ?? savedThreshold}"`)
  }

  const [existing] = await promotionModule.listPromotions(
    { code: FREE_PLATE_PROMO_CODE },
    { relations: ["application_method", "application_method.target_rules", "application_method.target_rules.values"] }
  )

  const targetId = (existing?.application_method as any)?.target_rules?.[0]?.values?.[0]?.value
  if (existing && targetId !== plate.id) {
    throw new Error(
      `Promotion ${FREE_PLATE_PROMO_CODE} already exists for a different product (${targetId}). ` +
        `Delete it in the admin first, then run this again.`
    )
  }

  logger.info(
    `[Free Plate] ${dryRun ? "(dry run) " : ""}"${plate.title}" (${plate.id}) ` +
      `free when other products + delivery are above ₹${threshold}`
  )

  if (dryRun) {
    logger.info(
      `[Free Plate] (dry run) promotion ${existing ? `exists, status "${existing.status}"` : "would be created"}`
    )
    return
  }

  // Saved last when creating: SETUP_ONCE treats it as "setup finished", so a run
  // that fails halfway is completed on the next start instead of being skipped.
  const saveThreshold = () =>
    productModule.updateProducts(plate.id, {
      metadata: { ...(plate.metadata ?? {}), [FREE_PLATE_THRESHOLD_KEY]: threshold },
    })

  if (existing) {
    await saveThreshold()
    logger.info(
      `[Free Plate] Limit saved. Promotion already exists, status "${existing.status}".`
    )
    return
  }

  const [promotion] = await promotionModule.createPromotions([
    {
      code: FREE_PLATE_PROMO_CODE,
      type: PromotionType.STANDARD,
      status: PromotionStatus.ACTIVE,
      // Not automatic: Medusa would then discount every plate, because it has no
      // rule for the cart limit. The cart hook applies it when the cart qualifies.
      is_automatic: false,
      application_method: {
        type: ApplicationMethodType.PERCENTAGE,
        target_type: ApplicationMethodTargetType.ITEMS,
        allocation: ApplicationMethodAllocation.EACH,
        max_quantity: 1,
        value: 100,
        target_rules: [
          {
            description: plate.title,
            attribute: "items.product.id",
            operator: PromotionRuleOperator.IN,
            values: [plate.id],
          },
        ],
      },
    },
  ])

  await saveThreshold()

  logger.info(`[Free Plate] Created promotion ${promotion.id} (${FREE_PLATE_PROMO_CODE}). The offer is live.`)
}
