export interface FileOut { filename: string; file: string }
/** Hands the person an Excel file that came as part of an answer. */
export function saveFile(r: FileOut) {
  const bytes = Uint8Array.from(atob(r.file), (c) => c.charCodeAt(0)); const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })); a.download = r.filename; a.click(); URL.revokeObjectURL(a.href);
}
