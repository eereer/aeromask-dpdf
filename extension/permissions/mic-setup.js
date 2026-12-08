import { extApi } from '../shared/browser-api.js';
import { MSG } from '../shared/constants.js';

const grantBtn = document.getElementById('grantBtn');
const statusBox = document.getElementById('statusBox');

async function requestMic() {
  statusBox.textContent = 'Requesting raw microphone stream...';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    });
    const track = stream.getAudioTracks()[0];
    const label = track?.label || 'Default Microphone';
    for (const t of stream.getTracks()) t.stop();

    const res = await extApi.sendMessage({ type: MSG.MIC_PERMISSION_GRANTED });
    const detectedLabel = res?.data?.telemetry?.activeMicLabel || label;
    statusBox.textContent = `Permission granted (${detectedLabel}). You can close this tab and reopen the AeroMask DPDF popup.`;
    grantBtn.textContent = 'Access Granted — Close Tab';
    grantBtn.onclick = () => window.close();
  } catch (err) {
    statusBox.textContent = `Permission failed: ${err?.message || err}`;
  }
}

grantBtn.addEventListener('click', requestMic);
void requestMic();
