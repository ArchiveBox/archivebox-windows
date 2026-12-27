const video = document.querySelector('video');
const message = document.querySelector('p');
const canvas = document.createElement('canvas');
const context = canvas.getContext('2d', {willReadFrequently:true});

function stop() {
    video.srcObject?.getTracks().forEach(track => track.stop());
}
window.addEventListener('pagehide', stop);

function scan() {
    if (!video.videoWidth || video.paused) return;
    // Decode directly on this device. Only the link goes to the native UI.
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const frame = context.getImageData(0, 0, canvas.width, canvas.height);
    const code = jsQR(frame.data, frame.width, frame.height);
    if (code?.data.startsWith('archivebox://connect?')) {
        stop();
        window.chrome.webview.postMessage(code.data);
        return;
    }
    if (code) message.textContent = 'Scan an ArchiveBox server QR code.';
    setTimeout(scan, 140);
}

async function start() {
    try {
        video.srcObject = await navigator.mediaDevices.getUserMedia({video:{width:{ideal:1280}}, audio:false});
        await video.play();
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        scan();
    } catch (error) {
        stop();
        message.textContent = error.name === 'NotAllowedError'
            ? 'Allow camera access in Windows Settings.' : 'Could not open the camera.';
    }
}
void start();
