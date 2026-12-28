/** The addresses at which Captain phones, kitchen screens and other counters reach this POS. */
import type { NetworkInterfaceInfo } from "node:os";

/** Adapters of VPNs, virtual machines and containers: other devices in the shop cannot reach them. */
const VIRTUAL = /vethernet|virtualbox|vmware|vmnet|hyper-v|wsl|docker|^br-|^bridge|^veth|virbr|^utun|^tun|^tap|^wg|wireguard|openvpn|vpn|tailscale|zerotier|^zt|hamachi|nordlynx|bluetooth|loopback|^awdl|^llw/i;

function rank(name: string, address: string): number {
  // VirtualBox's own network often sits on an adapter called just "Ethernet 2"
  if (VIRTUAL.test(name) || address.startsWith("192.168.56.")) return 10;
  if (address.startsWith("192.168.")) return 0;
  if (address.startsWith("10.")) return 1;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
  return 3;
}

/** Best address first. Empty when the computer is on no network. */
export function lanAddresses(nets: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  return Object.entries(nets)
    .flatMap(([name, list]) => (list ?? []).map((net) => ({ name, net })))
    // 169.254.x.x: the computer made it up, because no router gave it an address
    .filter(({ net }) => net.family === "IPv4" && !net.internal && !net.address.startsWith("169.254."))
    .sort((a, b) => rank(a.name, a.net.address) - rank(b.name, b.net.address))
    .map(({ net }) => net.address);
}
