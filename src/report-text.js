// An adb error names the phone by its serial number, or by a Wi-Fi name that holds it. The toast keeps it;
// the report does not get it, because device identifiers stay on this computer.
export const noDeviceIds = text => String(text)
  .replace(/device '[^']*'/g, 'device <id>')
  .replace(/\badb-[\w-]+\._adb-tls-connect\._tcp\.?/g, '<id>');
