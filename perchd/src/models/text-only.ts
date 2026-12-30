/** A model that can't read images: they are left out of what it is sent, since many servers refuse the whole request over one. */

import type { Message, Model } from "./types";

const NOTE = "[image left out: this model can't see images. Read the page with snapshot instead.]";

function withoutImage(m: Message): Message {
  if (m.role === "assistant" || !m.image) return m;
  const { image: _, ...rest } = m;
  return rest.role === "tool" ? { ...rest, content: `${rest.content}\n${NOTE}` } : { ...rest, text: `${rest.text}\n${NOTE}` };
}

export function textOnly(model: Model): Model {
  return { ...model, turn: (req, signal) => model.turn({ ...req, messages: req.messages.map(withoutImage) }, signal) };
}
