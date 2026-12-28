import { describe, expect, it } from "vitest";
import { lanAddresses } from "../../utils/lan-address.js";

const on = (address: string, internal = false) => [{ address, family: "IPv4", internal, netmask: "", mac: "", cidr: null }] as any;

describe("the address shown on the POS", () => {
  it("is the shop's Wi-Fi or cable, not a VPN or virtual adapter listed before it", () => {
    expect(lanAddresses({ "vEthernet (WSL)": on("172.28.0.1"), "Ethernet 2": on("192.168.56.1"), Tailscale: on("100.90.1.2"), "Wi-Fi": on("192.168.1.5") })[0]).toBe("192.168.1.5");
    expect(lanAddresses({ "OpenVPN TAP": on("10.8.0.6"), Ethernet: on("10.0.0.12") })[0]).toBe("10.0.0.12");
    expect(lanAddresses({ docker0: on("172.17.0.1"), eth0: on("172.20.1.4") })[0]).toBe("172.20.1.4");
  });
  it("is empty without a network, instead of an address nobody can reach", () => {
    expect(lanAddresses({ lo0: on("127.0.0.1", true), "Wi-Fi": on("169.254.10.20") })).toEqual([]);
  });
});
