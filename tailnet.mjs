import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BlockList, createServer, isIPv4 } from 'node:net';
import { join } from 'node:path';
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

// Android NSD resolves the service target as well as its URL. Announce
// only the Tailscale address, never the PC's LAN or loopback adapters.
function advertise(ip, url, report) {
    const service = '_archivebox._tcp.local';
    const suffix = ip.replaceAll('.', '-');
    const name = 'ArchiveBox (Tailscale) ' + suffix + '.' + service;
    const host = 'archivebox-' + suffix + '.local';
    const records = [
        {name:service, type:'PTR', data:name},
        {name, type:'SRV', flush:true, data:{port, target:host, priority:0, weight:0}},
        {name, type:'TXT', flush:true, data:[Buffer.from('url=' + url)]},
        {name:host, type:'A', flush:true, data:ip}
    ];
    const dns = multicastDNS();
    const send = (ttl, done) => dns.respond(records.map(record => ({...record, ttl})), done);
    dns.on('error', error => report({tailnetStatus:'Nearby discovery unavailable. ' + error.message}));
    dns.on('ready', () => send(120));
    dns.on('query', ({questions}) => {
        if (questions.some(q => records.some(r => q.name.toLowerCase() === r.name.toLowerCase() && (q.type === r.type || q.type === 'ANY')))) send(120);
    });
    return () => send(0, () => dns.destroy());
}

export function shareTailnet(device, forward, report) {
    if (!device) {
        report({tailnetStatus:'Connect Tailscale and restart the local server.'});
        return;
    }
    const {ip} = device;
    const url = 'http://' + ip + ':' + port + '/';
    const clients = new Set();
    let withdraw, closed = false;
    const listener = createServer({allowHalfOpen:true, pauseOnConnect:true}, socket => {
        if (closed || !addresses.check(socket.remoteAddress)) return socket.destroy();
        clients.add(socket);
        socket.once('close', () => clients.delete(socket));
        forward(socket);
    });
    const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(check);
        listener.close();
        for (const client of clients) client.destroy();
        withdraw?.();
        report({tailnet:''});
    };
    // Never leave an advertisement behind after logging out or switching
    // tailnets. A new address also needs a new Django allowed-hosts list.
    const check = setInterval(async () => {
        if ((await tailscaleDevice())?.ip !== ip && !closed) {
            close();
            report({tailnetStatus:'Connect Tailscale and restart the local server.'});
        }
    }, 30000);
    listener.on('error', error => {
        close();
        report({tailnetStatus:'Could not share ArchiveBox. ' + error.message});
    });
    listener.listen(port, ip, async () => {
        try {
            // Warm Django's OpenAPI schema before Android's two-second
            // discovery probe. Publish only after checking the actual route.
            const res = await fetch(url + 'api/v1/openapi.json', {redirect:'error', signal:AbortSignal.timeout(15000)});
            const schema = await res.json();
            if (!res.ok || !schema.info?.title?.includes('ArchiveBox') ||
                !['/cli/add','/auth/check_api_token'].every(path => Object.keys(schema.paths).some(key => key.endsWith(path)))) throw Error('ArchiveBox API unavailable.');
            if (closed) return;
            report({tailnet:url});
            withdraw = advertise(ip, url, report);
        } catch (error) {
            if (closed) return;
            close();
            report({tailnetStatus:'Could not verify Tailscale access. ' + error.message});
        }
    });
    return close;
}
