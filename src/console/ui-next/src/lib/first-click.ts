/**
 * For a button that writes. `disabled={pending}` lands only after a re-render, which the second
 * click of a double click beats, so the write would run twice.
 *
 * @param onClick - What the button does
 * @returns Click handler that drops the second and later clicks of one burst
 */
export function firstClick<E extends { readonly detail: number; preventDefault?: () => void }>(
  onClick: (event: E) => void,
): (event: E) => void {
  return (event) => {
    // A dropped click must not submit a form either.
    if (event.detail > 1) event.preventDefault?.();
    else onClick(event);
  };
}
