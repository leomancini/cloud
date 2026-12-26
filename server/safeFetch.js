import { BlockList, isIP } from "net";
import { lookup as dnsLookup } from "dns";
import { Agent, buildConnector, fetch } from "undici";

// Fetch for addresses that people give us. It only reaches public web servers:
// never this machine, the local network or a non-web port. The checks run on
// every connection, so redirects and changing DNS answers are covered too.

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
]) {
  blocked.addSubnet(net, prefix, "ipv4");
}
// Tunnelling and documentation ranges inside the public IPv6 range
for (const [net, prefix] of [
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
]) {
  blocked.addSubnet(net, prefix, "ipv6");
}
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6)
    return publicV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  return false;
}

const refuse = () => new Error("Address not allowed");

function publicLookup(hostname, options, callback) {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const allowed = addresses.filter((a) => isPublicAddress(a.address));
    if (!allowed.length) return callback(refuse());
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

const connect = buildConnector({ lookup: publicLookup, timeout: 8000 });

const agent = new Agent({
  connect(options, callback) {
    const host = options.hostname.replace(/^\[|\]$/g, "");
    const port = Number(options.port) || (options.protocol === "https:" ? 443 : 80);
    if (port !== 80 && port !== 443) return callback(refuse(), null);
    // Plain IP addresses skip the DNS lookup, so check them here
    if (isIP(host) && !isPublicAddress(host)) return callback(refuse(), null);
    connect(options, callback);
  },
});

export function safeFetch(url, { timeout = 8000, ...options } = {}) {
  return fetch(url, {
    ...options,
    redirect: "follow",
    signal: AbortSignal.timeout(timeout), // covers reading the body as well
    dispatcher: agent,
  });
}

// Reads a body, or returns null once it goes over the limit
export async function readLimited(response, limit) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
