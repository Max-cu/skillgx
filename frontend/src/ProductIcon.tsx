const productControls = ["search", "list-filter", "plus", "eye", "eye-off", "x", "table-2", "columns-3", "calendar-days", "circle-dashed",
  "expand", "minimize-2", "chevron-up", "chevron-down", "hammer"] as const;
type ProductControlName = (typeof productControls)[number];
const activityIcons = ["brain", "terminal", "layers-3"] as const;
type ActivityIconName = (typeof activityIcons)[number];

export type ProductIconName = ProductControlName | ActivityIconName
  | "skillgo" | "square-pen" | "book-open-text" | "blocks" | "messages-square" | "compass"
  | "presentation" | "file-search" | "list-checks" | "paperclip" | "at-sign"
  | "users" | "quote" | "circle-gauge" | "package-2" | "circle-play" | "clock"
  | "circle-check" | "circle-pause" | "upload" | "square-check" | "square";

export default function ProductIcon({ name, size = 17 }: { name: ProductIconName; size?: number }) {
  const sprite = activityIcons.includes(name as ActivityIconName) ? "skillgx-product-activity.svg"
    : productControls.includes(name as ProductControlName) ? "skillgx-product-controls.svg?v=3" : "skillgx-product-icons-v2.svg";
  return <svg className="skillgx-product-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <use href={`/assets/${sprite}#${name}`} width={24} height={24} />
  </svg>;
}
