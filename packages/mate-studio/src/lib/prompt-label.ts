import { promptName, type PromptTarget, type WorkLaunchOffer } from "@uniqbit/mate-core/studio";

export function promptLabel(
  offer: Pick<WorkLaunchOffer, "label" | "subject">,
  target: PromptTarget,
  showSubject: boolean,
): string {
  const prompt = `${offer.label} ${promptName(target)}`;
  return showSubject ? `${prompt}: ${offer.subject}` : prompt;
}

export function sharesAction(offers: readonly WorkLaunchOffer[], offer: WorkLaunchOffer): boolean {
  return offers.some(({ action, subject }) => action === offer.action && subject !== offer.subject);
}
