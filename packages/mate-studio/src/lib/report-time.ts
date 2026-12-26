const pad = (part: number): string => String(part).padStart(2, "0");

export function formatReportTime(createdAt: number): string {
  const at = new Date(createdAt);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}
