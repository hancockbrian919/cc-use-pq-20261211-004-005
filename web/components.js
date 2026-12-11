export const waitingNames = {
  scan: '待实扫',
  discrepancy: '实扫有差异',
  customs: '待清单查验',
  security: '待安检',
  ramp: '可预留',
  allocated: '已预留',
  dispatched: '已交接'
};

export function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = String(value);
  if (className) element.className = className;
  return element;
}

export function button(label, click) {
  const element = node('button', label);
  element.type = 'button';
  element.addEventListener('click', click);
  return element;
}

export async function request(path, options) {
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message), result);
  return result;
}
