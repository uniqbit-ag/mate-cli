/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { Box } from "ink";

import { Text } from "./text";

interface WizardFooterProps {
  hint: string;
}

export function WizardFooter({ hint }: WizardFooterProps) {
  return (
    <Box marginTop={1}>
      <Text dimColor>{hint}</Text>
    </Box>
  );
}
