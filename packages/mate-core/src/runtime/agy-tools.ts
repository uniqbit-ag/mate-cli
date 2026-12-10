/**
 * The Antigravity CLI tools Mate's `PreToolUse` guard judges: the documented
 * shell and file tools, plus the names older Antigravity builds still use.
 */
export const AGY_GUARDED_TOOLS = [
  "run_command",
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "grep_search",
  "codebase_search",
] as const;
