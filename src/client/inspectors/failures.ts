import type { InspectorFailure } from "../../shared/inspectors.js";
import { CHAT_MODELS } from "../../shared/models.js";
import { el, muted, reader } from "./ui.js";

export const modelLabel = (id: string) => CHAT_MODELS.find(model => model.id === id)?.label ?? id;

/** Failed attempts with Google's raw block fields, so intermittent blocks can be told apart from safety blocks. */
export function failureList(failures: InspectorFailure[]) {
  const list = el("div", "inspector-list");
  for (const failure of failures) {
    const card = el("article", "inspector-card inspector-failure");
    card.dataset.blocked = String(failure.blocked);
    const when = new Date(failure.at * 1000).toLocaleString();
    const model = `${modelLabel(failure.model)}${failure.backup ? " (backup)" : ""}`;
    const status = failure.status === null ? "" : ` · HTTP ${failure.status}`;
    card.append(el("strong", "", `${failure.step} · ${model}${status}`),
      muted([failure.key_name ? `Key: ${failure.key_name}` : "", when].filter(Boolean).join(" · ")),
      el("p", "", failure.message));
    if (failure.details) card.append(reader(JSON.stringify(failure.details, null, 2), "Google block details"));
    list.append(card);
  }
  return list;
}
