import type { Apartment } from '../domain/schema.ts'
import { applyDesignStudy } from '../domain/design-variants.ts'
import { applyKitchenLivingWallColor, kitchenLivingWallColors } from '../domain/kitchen-living-wall-colors.ts'
import { buildCanonical } from './build-canonical.ts'
import { prepareWalkthroughApartment } from './walking-space.ts'

// Explicit model injection on the CLI export page can supply geometry outside the preset catalog.
export async function buildCustomViewerScene(base: Apartment, studyId: string, colorId: string, inside: boolean) {
  const study = applyDesignStudy(base, studyId)
  const paint = kitchenLivingWallColors.find(color => color.id === colorId)
  const source = paint ? applyKitchenLivingWallColor(study, paint) : study
  const model = inside ? prepareWalkthroughApartment(source) : source
  return { model, root: await buildCanonical(model), bounds: undefined, recipeId: undefined }
}
