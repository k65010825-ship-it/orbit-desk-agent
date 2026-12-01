/** The current OpenDot desktop boundary; CSS and JS consumers must agree. */
export const SHELL_DESKTOP_MIN_WIDTH_PX = 768;
export const SHELL_DESKTOP_MEDIA_QUERY = `(min-width: ${SHELL_DESKTOP_MIN_WIDTH_PX}px)`;

/** Named regions are composition points, not new stores or lifecycle owners. */
export interface ShellSlots<T> {
  navigation: T;
  conversation: T;
  composer: T;
  context: T | null;
}
