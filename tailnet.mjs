import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BlockList, createServer, isIPv4, isIPv6 } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { networkInterfaces } from 'node:os';
import multicastDNS from 'multicast-dns';

const addresses = new BlockList();
addresses.addSubnet('100.64.0.0', 10);
const port = 5797;

// Ask the signed-in client for this device only. A CGNAT interface by
// itself could be an ISP connection, not a Tailscale adapter.
export async function tailscaleDevice() {
    const cli = process.platform === 'win32'
        ? join(process.env.ProgramFiles, 'Tailscale', 'tailscale.exe')
        : '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
    try {
        const {stdout} = await promisify(execFile)(cli, ['status','--json','--peers=false'], {windowsHide:true, timeout:5000});
        const status = JSON.parse(stdout);
        const ip = status.Self?.TailscaleIPs?.find(ip => isIPv4(ip) && addresses.check(ip));
        if (status.BackendState !== 'Running' || !ip || !Object.values(networkInterfaces()).flat().some(i => i.address === ip)) return;
        const dns = status.Self.DNSName?.replace(/\.$/,'');
        const hosts = [ip];
        if (status.CurrentTailnet?.MagicDNSEnabled && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(dns)) hosts.push(dns, dns.split('.')[0]);
        return {ip, hosts};
    } catch { return; }
}

const privateIPs = new BlockList();
for (const [ip, prefix] of [['10.0.0.0',8], ['172.16.0.0',12], ['192.168.0.0',16]]) privateIPs.addSubnet(ip, prefix);
privateIPs.addSubnet('fc00::', 7, 'ipv6');

const nonPublic = new BlockList();
for (const [ip, prefix] of [
    ['0.0.0.0',8], ['127.0.0.0',8], ['169.254.0.0',16], ['192.0.0.0',24], ['192.0.2.0',24],
    ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',3]
]) nonPublic.addSubnet(ip, prefix);
nonPublic.addSubnet('2001:db8::', 32, 'ipv6');

function publicAddress(ip) {
    if (nonPublic.check(ip, family(ip)) || privateIPs.check(ip, family(ip))) return false;
    return isIPv4(ip) ? !addresses.check(ip) : /^[23]/.test(ip);
}

const family = ip => isIPv4(ip) ? 'ipv4' : 'ipv6';
const host = ip => isIPv4(ip) ? ip : '[' + ip + ']';

// An RFC1918 address alone can belong to a VPN, a VM or public Wi-Fi.
// Get-NetIPConfiguration defaults to connected, non-virtual interfaces.
// No firewall changes or external probes are made on the user's behalf.
async function windowsProfiles() {
    if (process.platform !== 'win32') return;
    const script = `
        $ErrorActionPreference = 'Stop'
        $profiles = Get-NetFirewallProfile -PolicyStore ActiveStore
        $networks = foreach ($nic in Get-NetIPConfiguration) {
            $category = [string]$nic.NetProfile.NetworkCategory
            if (!$category) { continue }
            $profile = if ($category -eq 'DomainAuthenticated') { 'Domain' } else { $category }
            $firewall = $profiles | Where-Object Name -eq $profile
            [pscustomobject]@{
                name = $nic.InterfaceAlias
                index = $nic.InterfaceIndex
                private = $profile -in 'Private','Domain'
                ipv4 = [bool]$nic.IPv4DefaultGateway
                ipv6 = [bool]$nic.IPv6DefaultGateway
                open = [string]$firewall.Enabled -eq 'False'
            }
        }
        [Console]::OutputEncoding = [Text.UTF8Encoding]::new()
        ConvertTo-Json -InputObject @($networks) -Compress
    `;
    try {
        const command = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const {stdout} = await promisify(execFile)(command, ['-NoProfile','-NonInteractive','-Command',script], {windowsHide:true, timeout:10000});
        return JSON.parse(stdout);
    } catch { return []; }
}

export async function networkDevices() {
    const [tailnet, profiles] = await Promise.all([tailscaleDevice(), windowsProfiles()]);
    const devices = [];
    for (const [name, entries] of Object.entries(networkInterfaces())) {
        const nic = profiles?.find(item => item.name === name);
        const index = nic?.index ?? entries.find(item => item.scopeid)?.scopeid;
        for (const {address:ip, cidr, internal} of entries) {
            // Scoped link-local addresses have no unambiguous HTTP URL on a peer.
            if (!cidr || (isIPv6(ip) && /^fe[89ab]/i.test(ip))) continue;
            const lan = !internal && isIPv4(ip) && privateIPs.check(ip) && (!profiles || nic?.private);
            const wan = !internal && nic?.open && nic[family(ip)] && publicAddress(ip);
            const network = ip === tailnet?.ip ? 'tailnet' : lan ? 'lan' : wan ? 'wan' : 'custom';
            devices.push({name, ip, cidr, index, internal, network});
        }
    }
    // Django compares bracketed IPv6 literals, while ArchiveBox also
    // compares URL.hostname, which strips brackets. Keep both exact forms.
    const hosts = new Set(tailnet?.hosts);
    for (const {ip} of devices) {
        hosts.add(host(ip));
        hosts.add(ip);
    }
    return {devices, hosts:[...hosts]};
}

// A health response identifies ArchiveBox without generating the full
// OpenAPI schema in a guest VM or passing credentials to a nearby server.
async function discover(address) {
    const candidates = new Map();
    async function verify(url) {
        const result = await fetch(new URL('/health/',url), {redirect:'error',signal:AbortSignal.timeout(3000)});
        await result.body?.cancel();
        return result.ok && result.headers.get('X-ArchiveBox-Health') === 'OK' ? url : null;
    }
    function check(url) {
        if (!candidates.has(url) && candidates.size < 32) candidates.set(url, verify(url).catch(() => null));
    }
    if (address) check(address);
    const service = '_archivebox._tcp.local';
    // A PC with Wi-Fi, Ethernet and a VPN has several possible multicast
    // routes. Query each attached private network over its own adapter.
    const sockets = [];
    for (const {address:ip, internal} of Object.values(networkInterfaces()).flat()) {
        if (internal || !isIPv4(ip) || (!privateIPs.check(ip) && !addresses.check(ip))) continue;
        const dns = multicastDNS({interface:ip, bind:'0.0.0.0'});
        sockets.push(dns);
        // Only contact the sender. Arbitrary hosts in TXT and SRV records
        // have not necessarily offered an ArchiveBox service.
        dns.on('response', ({answers, additionals}, sender) => {
            if (!privateIPs.check(sender.address) && !addresses.check(sender.address)) return;
            for (const record of [...answers, ...additionals]) {
                if (record.type === 'SRV' && record.ttl && record.data.port &&
                    record.name.toLowerCase().endsWith('.' + service))
                    check('http://' + sender.address + ':' + record.data.port + '/');
            }
        });
        dns.on('error', () => dns.destroy());
        dns.on('ready', () => dns.query(service, 'PTR'));
    }
    if (sockets.length) await delay(1800);
    for (const dns of sockets) dns.destroy();
    return (await Promise.all(candidates.values())).filter(Boolean);
}

// Run separately from the VM so remote connections also work on a PC
// that has never started a local server.
if (import.meta.main) {
    const [, , command, address] = process.argv;
    if (command === 'discover') console.log(JSON.stringify(await discover(address)));
    if (command === 'status') {
        const {devices} = await networkDevices();
        console.log(JSON.stringify(devices));
    }
}

// Pin both the group membership and outgoing multicast to this interface.
// In particular, a tailnet address must never be advertised on public Wi-Fi.
function advertise({ip, index, network}, url, warn) {
    const v6 = isIPv6(ip);
    if (v6 && !index) return;
    const service = '_archivebox._tcp.local';
    const suffix = ip.replace(/[.:]/g, '-');
    const name = 'ArchiveBox (' + network + ') ' + suffix + '.' + service;
    const target = 'archivebox-' + suffix + '.local';
    const records = [
        {name:service, type:'PTR', data:name},
        {name, type:'SRV', flush:true, data:{port, target, priority:0, weight:0}},
        {name, type:'TXT', flush:true, data:[Buffer.from('url=' + url)]},
        {name:target, type:v6 ? 'AAAA' : 'A', flush:true, data:ip}
    ];
    const adapter = v6 ? '::%' + index : ip;
    const dns = multicastDNS(v6
        ? {type:'udp6', ip:'ff02::fb', interface:adapter, bind:'::'}
        : {interface:adapter, bind:'0.0.0.0'});
    let active = false, closed = false;
    const send = (ttl, done) => dns.respond(records.map(record => ({...record, ttl})), done);
    function stop() {
        if (closed) return;
        closed = true;
        if (active) send(0, () => dns.destroy());
        else dns.destroy();
    }
    function fail(error) {
        if (closed) return;
        // A multicast interface error would otherwise fall back to the OS route.
        active = false;
        stop();
        warn('Nearby discovery unavailable. ' + error.message);
    }
    dns.on('error', fail);
    dns.on('warning', error => { if (error.code) fail(error); });
    dns.on('ready', () => {
        if (closed) return;
        active = true;
        send(120);
    });
    dns.on('query', ({questions}) => {
        if (active && !closed && questions.some(q => records.some(r => q.name.toLowerCase() === r.name.toLowerCase() && (q.type === r.type || q.type === 'ANY')))) send(120);
    });
    return stop;
}

function shareNetwork(device, forward, changed) {
    const {ip, network} = device;
    const subnet = new BlockList();
    subnet.addSubnet(ip, Number(device.cidr.split('/')[1]), family(ip));
    const clients = new Set();
    let withdraw, closed = false;
    const listener = createServer({allowHalfOpen:true, pauseOnConnect:true}, socket => {
        const peer = socket.remoteAddress;
        if (closed || !peer || (network === 'tailnet' && !addresses.check(peer)) ||
            (network === 'lan' && (!privateIPs.check(peer) || !subnet.check(peer)))) return socket.destroy();
        clients.add(socket);
        socket.once('close', () => clients.delete(socket));
        forward(socket);
    });
    const close = () => {
        if (closed) return;
        closed = true;
        listener.close();
        for (const client of clients) client.destroy();
        withdraw?.();
    };
    function failed(error) {
        if (closed) return;
        close();
        changed('', ip + ': ' + error.message);
    }
    listener.on('error', failed);
    listener.listen({port, host:ip, ipv6Only:isIPv6(ip)}, async () => {
        try {
            // /health/ skips host validation. Ask Django for the API root
            // without generating the full OpenAPI schema on every interface.
            const url = 'http://' + host(ip) + ':' + port + '/';
            const result = await fetch(url + 'api/v1/', {method:'HEAD', redirect:'manual', signal:AbortSignal.timeout(15000)});
            if (!result.ok && !(result.status === 302 && result.headers.get('location') === '/api/v1/docs'))
                throw Error('ArchiveBox API returned HTTP ' + result.status);
            if (closed) return;
            changed(url);
            if (!device.internal && network !== 'wan' && !publicAddress(ip)) withdraw = advertise(device, url, message => changed(url, message));
        } catch (error) { failed(error); }
    });
    return close;
}

// One socket per IP even when Custom overlaps an enabled network. Retain
// active downloads on unchanged addresses when another checkbox changes.
export function shareNetworks(initial, forward, report) {
    const listeners = new Map();
    let current = initial.devices, settings, closed = false, checking = false, missing = '', previous;
    function publish() {
        // Avoid replacing a QR code that is open while the NIC list refreshes.
        const sharing = [...listeners.values()].map(({network, url, error}) => ({network, url, error}));
        const state = JSON.stringify({sharing, missing});
        if (previous === state) return;
        previous = state;
        report({networkStatus:missing, sharing});
    }
    function update(next) {
        if (closed) return;
        settings = next;
        const custom = new Set((settings.any ? '' : settings.custom || '').split(',').map(ip => ip.trim()).filter(Boolean));
        const selected = new Map();
        for (const device of current) {
            const {ip, network} = device;
            const explicit = custom.delete(ip);
            if (!settings.any && !explicit && (network === 'custom' || !settings[network])) continue;
            selected.set(ip, device);
        }
        for (const [ip, entry] of listeners) {
            const device = selected.get(ip);
            if (device && entry.name === device.name && entry.cidr === device.cidr && entry.network === device.network && !entry.failed) continue;
            entry.close();
            listeners.delete(ip);
        }
        const unknown = [...custom];
        for (const [ip, device] of selected) {
            if (listeners.has(ip)) continue;
            // Django reads ALLOWED_HOSTS once at boot, before any listeners open.
            if (!initial.hosts.includes(host(ip))) { unknown.push(ip); continue; }
            const entry = {...device};
            listeners.set(ip, entry);
            entry.close = shareNetwork(device, forward, (url, error) => {
                entry.url = url;
                entry.error = error;
                entry.failed = !url;
                publish();
            });
        }
        missing = unknown.length ? 'Unavailable addresses: ' + unknown.join(', ') : '';
        publish();
    }
    const timer = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
            current = (await networkDevices()).devices;
            update(settings);
        } finally { checking = false; }
    }, 30000);
    return {update, close() {
        closed = true;
        clearInterval(timer);
        for (const entry of listeners.values()) entry.close();
        listeners.clear();
    }};
}
