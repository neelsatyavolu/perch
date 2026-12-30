/** A shortcut, one keycap per key. */
export function Keys({ keys }: { readonly keys: string }) {
  return <span class="tr-keys">{[...keys].map((k, i) => <kbd key={i}>{k}</kbd>)}</span>;
}
