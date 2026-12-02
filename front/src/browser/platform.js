import {VoiceSession} from '/voice/session.js';
// Browser platform adapters only. Application state and UI live in Rust.
export function watchMedia(query, callback) {
  const media=matchMedia(query), update=()=>callback(media.matches);
  update();media.addEventListener('change',update);
  return ()=>media.removeEventListener('change',update);
}
export function trackViewport() {
  const viewport=window.visualViewport, root=document.documentElement;
  let frame;
  const update=()=>{
    frame=undefined;
    // Preserve native pinch zoom and panning; do not reflow the app under it.
    if(viewport && Math.abs(viewport.scale-1)>.05)return;
    const height=viewport?.height||innerHeight;
    root.style.setProperty('--app-height',`${height}px`);
    root.style.setProperty('--app-top',`${viewport?.offsetTop||0}px`);
    root.classList.toggle('short-viewport',height<500);
  };
  const schedule=()=>{if(frame===undefined)frame=requestAnimationFrame(update);};
  update();window.addEventListener('resize',schedule);
  viewport?.addEventListener('resize',schedule);viewport?.addEventListener('scroll',schedule);
  return ()=>{cancelAnimationFrame(frame);window.removeEventListener('resize',schedule);viewport?.removeEventListener('resize',schedule);viewport?.removeEventListener('scroll',schedule);root.style.removeProperty('--app-height');root.style.removeProperty('--app-top');root.classList.remove('short-viewport');};
}
export async function copyText(text) {
  if(!navigator.clipboard?.writeText)throw new Error('当前浏览器不支持复制，请选择译文后手动复制。');
  try { await navigator.clipboard.writeText(text); }
  catch { throw new Error('未获得剪贴板权限，请选择译文后手动复制。'); }
}
export function fitDictionaryHistory() {
  let frame;
  const resize = new ResizeObserver(schedule);
  const mutations = new MutationObserver(schedule);
  function schedule() {
    if (frame === undefined) frame = requestAnimationFrame(update);
  }
  function update() {
    frame = undefined;
    const panel = document.querySelector('.dictionary-history');
    if (!panel) return;
    const main = panel.closest('main');
    const footer = document.querySelector('.footer');
    const rows = [...panel.querySelectorAll('.history-row')];
    if (!rows.length) return;
    rows.forEach(row => { row.hidden = false; });
    const gap = parseFloat(getComputedStyle(panel).rowGap);
    const rowSpace = rows[0].getBoundingClientRect().height + gap;
    const bounds = panel.getBoundingClientRect();
    // Measure at the document's scroll origin so scrolling never reveals extra rows.
    const top = bounds.top + scrollY;
    const tail = parseFloat(getComputedStyle(main).paddingBottom) + (footer?.offsetHeight || 0);
    const viewport = document.documentElement.clientHeight;
    // On narrow screens history follows the definition and can begin below the fold.
    const available = matchMedia('(max-width: 950px)').matches && top >= viewport
      ? viewport - tail : viewport - top - tail;
    const count = Math.max(0, rows.length - Math.ceil((bounds.height - available) / rowSpace));
    rows.slice(count).forEach(row => { row.hidden = true; });
  }
  frame = requestAnimationFrame(() => {
    frame = undefined;
    const page = document.querySelector('.dictionary-page');
    if (!page) return;
    mutations.observe(page, {childList: true, subtree: true, characterData: true});
    for (const element of [page, document.querySelector('.header'), document.querySelector('.footer')]) {
      if (element) resize.observe(element);
    }
    update();
  });
  window.addEventListener('resize', schedule);
  return () => {
    cancelAnimationFrame(frame);
    window.removeEventListener('resize', schedule);
    mutations.disconnect();
    resize.disconnect();
  };
}
export function followChat() {
  let feed, height=0, first, pinned=true, stopped=false;
  const onScroll=()=>{ pinned=feed.scrollHeight-feed.clientHeight-feed.scrollTop<80; };
  const update=()=>{
    if(stopped)return;
    const next=document.querySelector('.chat-messages');
    if(next!==feed){if(feed)resize.unobserve(feed);feed?.removeEventListener('scroll',onScroll);feed=next;height=0;first=undefined;pinned=true;if(feed)resize.observe(feed);feed?.addEventListener('scroll',onScroll,{passive:true});}
    if(!feed)return;
    const nextFirst=feed.querySelector('.message');
    if(first&&first.isConnected&&nextFirst!==first)feed.scrollTop+=feed.scrollHeight-height;
    else if(pinned)feed.scrollTop=feed.scrollHeight;
    height=feed.scrollHeight;first=nextFirst;
  };
  const observer=new MutationObserver(update);
  observer.observe(document.body,{childList:true,subtree:true,characterData:true});
  const resize=new ResizeObserver(update);
  const frame=requestAnimationFrame(()=>{update();if(feed)resize.observe(feed);});
  return ()=>{stopped=true;cancelAnimationFrame(frame);observer.disconnect();resize.disconnect();feed?.removeEventListener('scroll',onScroll);};
}
let recorder, stream, chunks = [], pending, timer, audio, objectUrl, starting = false, audioGeneration = 0;
let recordingSequence=0, recordingOwner, rejectRecording;
function release() {
  clearTimeout(timer);
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
}
export async function startRecording() {
  if (recorder || starting || pending) throw new Error('请先停止并提交正在进行的录音');
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.MediaRecorder) throw new Error('当前浏览器不支持录音，请使用 HTTPS 或 localhost');
  stopAudio();
  starting = true;
  const owner=++recordingSequence;
  recordingOwner=owner;
  try {
    const acquired = await navigator.mediaDevices.getUserMedia({audio: true});
    if (recordingOwner !== owner) {
      acquired.getTracks().forEach(track => track.stop());
      throw new Error('录音已取消');
    }
    stream = acquired;
    const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t));
    recorder = new MediaRecorder(stream, mimeType ? {mimeType} : {});
    chunks = [];
    pending = new Promise((resolve, reject) => {
      rejectRecording=reject;
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => { release(); recorder = undefined; reject(new Error('录音失败，请重试')); };
      recorder.onstop = async () => {
        const blob = new Blob(chunks, {type: recorder?.mimeType || mimeType});
        release(); recorder = undefined;
        try {
          if (!blob.size) throw new Error('没有录到声音，请重试');
          const context = new AudioContext();
          let decoded;
          try { decoded = await context.decodeAudioData(await blob.arrayBuffer()); }
          finally { await context.close(); }
          // Downmix and resample to mono 16k PCM, the ASR services' WAV format.
          const rate = 16000, length = Math.floor(decoded.duration * rate);
          if (!length) throw new Error('录音太短，请重试');
          const result = new ArrayBuffer(44 + length * 2), view = new DataView(result);
          const word = (offset, str) => [...str].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
          word(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); word(8, 'WAVE'); word(12, 'fmt ');
          view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
          view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
          word(36, 'data'); view.setUint32(40, length * 2, true);
          const channels = Array.from({length: decoded.numberOfChannels}, (_, i) => decoded.getChannelData(i));
          for (let i = 0; i < length; i++) {
            const position = i * decoded.sampleRate / rate, left = Math.floor(position), fraction = position - left;
            let sample = 0;
            for (const channel of channels) sample += (channel[left] || 0) * (1 - fraction) + (channel[Math.min(left + 1, channel.length - 1)] || 0) * fraction;
            sample = Math.max(-1, Math.min(1, sample / channels.length));
            view.setInt16(44 + i * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
          }
          const base64 = await new Promise((res, rej) => { const reader = new FileReader(); reader.onload = () => res(reader.result.split(',')[1]); reader.onerror = rej; reader.readAsDataURL(new Blob([result], {type: 'audio/wav'})); });
          resolve(base64);
        } catch (error) { reject(error); }
      };
    });
    // Prevent an unhandled rejection before the user presses Stop.
    pending.catch(() => {});
    recorder.start();
    timer = setTimeout(() => { if (recorder?.state === 'recording') recorder.stop(); }, 60000);
    return owner;
  } catch (error) {
    if (recordingOwner === owner) {
      release(); recorder=undefined; pending=undefined; recordingOwner=undefined; rejectRecording=undefined;
      starting=false;
    }
    throw error;
  }
  finally { if (recordingOwner === owner) starting=false; }
}
export async function stopRecording() {
  if (!pending) throw new Error('尚未开始录音');
  if (recorder?.state === 'recording') recorder.stop();
  const completion=pending;
  try { return await completion; }
  finally { if (pending===completion) { pending = undefined; recordingOwner=undefined; rejectRecording=undefined; } }
}
export function cancelRecording(owner) {
  if (owner!==recordingOwner) return;
  if (recorder) { recorder.onstop=null; recorder.onerror=null; recorder.ondataavailable=null; if(recorder.state==='recording')recorder.stop(); }
  release(); recorder=undefined; chunks=[];
  rejectRecording?.(new Error('录音已取消'));
  pending=undefined; recordingOwner=undefined; rejectRecording=undefined; starting=false;
}
export function stopAudio() {
  audioGeneration++;
  if (audio) { audio.onended=null; audio.pause(); } audio = undefined;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = undefined;
  globalThis.speechSynthesis?.cancel();
}
export async function playAudio(path, token) {
  stopAudio();
  const generation=audioGeneration;
  const response = await fetch(path, {headers: token ? {Authorization: `Bearer ${token}`} : {}});
  if (!response.ok) throw new Error('音频暂时不可用');
  const blob=await response.blob();
  if (generation!==audioGeneration) return;
  objectUrl = URL.createObjectURL(blob);
  audio = new Audio(objectUrl);
  audio.onended = () => { if(generation===audioGeneration)stopAudio(); };
  await audio.play();
}
export function speakText(text) {
  stopAudio();
  if (!globalThis.speechSynthesis) throw new Error('当前浏览器不支持朗读');
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = /[\u3400-\u9fff]/.test(text) ? 'zh-CN' : 'en-US';
  speechSynthesis.speak(utterance);
}
export function downloadText(filename, text) {
  const url=URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'}));
  const link=document.createElement('a'); link.href=url; link.download=filename;
  link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export async function uploadAvatar(token) {
  const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/png,image/jpeg,image/webp';
  const file = await new Promise(resolve => { input.onchange = () => resolve(input.files?.[0]); input.oncancel = () => resolve(); input.click(); });
  if (!file) return null;
  if (file.size > 5 * 1024 * 1024) throw new Error('头像不能超过 5 MB');
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
  const side = Math.min(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, (bitmap.width-side)/2, (bitmap.height-side)/2, side, side, 0, 0, 256, 256); bitmap.close();
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  const body = new FormData(); body.append('image', blob, 'avatar.png');
  const response = await fetch('/api/me/avatar', {method:'POST', headers:{Authorization:`Bearer ${token}`}, body});
  if (!response.ok) throw new Error('头像上传失败，请重新登录后重试');
  return await response.text();
}
export async function avatarData(token) {
  const response = await fetch('/api/me/avatar', {headers:{Authorization:`Bearer ${token}`}});
  if (!response.ok) return '/colang-logo.svg';
  const blob = await response.blob();
  return await new Promise((resolve,reject) => { const reader=new FileReader(); reader.onload=()=>resolve(reader.result); reader.onerror=reject; reader.readAsDataURL(blob); });
}
addEventListener('pagehide', () => { cancelRecording(recordingOwner); release(); stopAudio(); });

export function openVoice(callback,output) { const session=new VoiceSession(callback,output);void session.open();return session; }
export function closeVoice(session) { session?.close(); }
export function voiceReply(session,text,done) { session?.reply(text,done); }
export function voiceWaiting(session) { session?.waiting(); }
export function voiceReset(session) { session?.interrupt();session?.awaitReply(); }

export function voiceAudio(session,frame) { session?.audioEvent(JSON.parse(frame)); }


export async function playAudioData(encoded,mime) {
  if(!['audio/mpeg','audio/wav'].includes(mime)||encoded.length>3*1024*1024)throw Error('试听音频无效');
  stopAudio();const generation=audioGeneration;
  const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
  objectUrl=URL.createObjectURL(new Blob([bytes],{type:mime}));audio=new Audio(objectUrl);
  audio.onended=()=>{if(generation===audioGeneration)stopAudio();};await audio.play();
}

let navigationGeneration = 0;
export function focusPageHeading() {
  const generation = ++navigationGeneration;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (generation !== navigationGeneration) return;
    const heading = document.querySelector('main h1, main [role="heading"], main');
    if (heading) { heading.setAttribute('tabindex','-1'); heading.focus({preventScroll:true}); }
  }));
}
