/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { Text as InkText, type TextProps } from "ink";

import { colorEnabled } from "../../brand/terminal";

/** Ink's `Text`, unstyled when `NO_COLOR` is set, which Ink itself ignores. */
export function Text({ color, backgroundColor, bold, dimColor, ...props }: TextProps) {
  return colorEnabled(true, process.env) ? (
    <InkText {...{ color, backgroundColor, bold, dimColor }} {...props} />
  ) : (
    <InkText {...props} />
  );
}
