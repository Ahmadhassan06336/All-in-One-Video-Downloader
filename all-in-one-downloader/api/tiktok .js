const proxied = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;

export const config = { maxDuration: 300 };

async function apifyItems(actor, input) {
  const r = await fetch(`https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?maxTotalChargeUsd=1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.APIFY_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(`Apify ${r.status}: ${e.error?.message || 'request failed'}`);
  }
  return r.json();
}

async function apify(actor, input) {
  return (await apifyItems(actor, input))[0];
}

async function facebook(url, res) {
  try {
    const rows = await apifyItems('parsebird~facebook-media-downloader', { urls: [url], preferredQuality: 'hd' });
    const media = rows.filter(m => m.downloadUrl);
    if (!media.length) {
      console.error('Facebook actor result:', JSON.stringify(rows));
      return res.status(404).json({ error: 'Media not found. Check that the post is public.' });
    }
    const items = media.map((m, i) => {
      const photo = m.mediaType === 'photo';
      return {
        label: `Download ${photo ? 'photo' : 'video'}${media.length > 1 ? ' ' + (i + 1) : ''}`,
        url: m.downloadUrl,
        type: photo ? (m.format === 'png' ? 'png' : 'jpg') : 'mp4'
      };
    });
    res.json({ title: media[0].title || 'Facebook media', cover: media[0].thumbnailUrl || '', items });
  } catch (e) {
    console.error('Facebook error:', e.message);
    res.status(502).json({ error: 'Facebook download failed. Please try again later.' });
  }
}

async function youtube(url, quality, res) {
  const q = ['1080', '720', '480', '360'].includes(quality) ? quality : '720';
  try {
    const d = await apify('streamers~youtube-video-downloader', {
      videos: [{ url }],
      preferredQuality: q + 'p',
      preferredFormat: 'mp4',
      storeInKVStore: true
    });
    if (!d?.downloadedFileUrl) {
      console.error('YouTube actor result:', JSON.stringify(d));
      return res.status(404).json({ error: 'This YouTube video could not be downloaded.' });
    }
    res.json({
      title: d.title || 'YouTube video',
      items: [{ label: 'Download video', url: d.downloadedFileUrl, type: 'mp4', direct: true }]
    });
  } catch (e) {
    console.error('YouTube error:', e.message);
    res.status(502).json({ error: 'YouTube download failed. ' + e.message });
  }
}

// Follows redirects one step at a time, staying on snapchat.com.
async function snapchatPage(url) {
  let next = new URL(url);
  for (let i = 0; i < 6; i++) {
    if (next.protocol !== 'https:' || !/(^|\.)snapchat\.com$/.test(next.hostname))
      throw new Error('Link redirected outside Snapchat: ' + next.protocol + '//' + next.hostname);
    const r = await fetch(next, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
    const to = r.status >= 300 && r.status < 400 && r.headers.get('location');
    if (!to) {
      if (!r.ok) throw new Error('Snapchat ' + r.status);
      return r.text();
    }
    next = new URL(to, next);
  }
  throw new Error('Too many redirects');
}

async function snapchat(url, res) {
  try {
    const html = await snapchatPage(url);
    const clean = v => (v || '').replace(/&amp;/g, '&').replace(/\\u0026/g, '&').replace(/\\u002F/gi, '/');
    const meta = name => clean(html.match(new RegExp(`<meta[^>]+property="${name}"[^>]+content="([^"]+)"`, 'i'))?.[1]);
    const video = meta('og:video:secure_url') || meta('og:video') || clean(html.match(/"contentUrl"\s*:\s*"([^"]+)"/)?.[1]);
    if (!video) {
      console.error('Snapchat: no video link found on page', url);
      return res.status(404).json({ error: 'Video not found. Only public Snapchat Spotlight videos work.' });
    }
    res.json({ title: 'Snapchat video', cover: meta('og:image'), items: [{ label: 'Download video', url: video, type: 'mp4' }] });
  } catch (e) {
    console.error('Snapchat error:', e.message);
    res.status(502).json({ error: 'Snapchat download failed. ' + e.message });
  }
}

async function instagram(url, res) {
  const token = process.env.APIFY_TOKEN;
  if (!token) return res.status(500).json({ error: 'Instagram is not set up yet: APIFY_TOKEN is missing.' });
  try {
    const r = await fetch('https://snapinsta--instagram-downloader-api.apify.actor/api/download', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    const d = await r.json();
    if (!r.ok || !d.media?.length)
      return res.status(404).json({ error: d.error?.message || 'Media not found. Check that the post is public.' });
    const items = d.media.map((m, i) => {
      const video = String(m.fileType).startsWith('video') || /\.mp4(\?|$)/.test(m.url);
      return {
        label: `Download ${video ? 'video' : 'photo'}${d.media.length > 1 ? ' ' + (i + 1) : ''}`,
        url: m.url,
        type: video ? 'mp4' : 'jpg',
        direct: !proxied.test(new URL(m.url).hostname)
      };
    });
    res.json({ title: 'Instagram media', cover: d.media[0].thumbnail || '', items });
  } catch {
    res.status(502).json({ error: 'The server is busy. Please try again shortly.' });
  }
}

export default async function handler(req, res) {
  const url = String(req.query.url || '').trim();
  if (/^https:\/\/(www\.)?instagram\.com\//i.test(url)) return instagram(url, res);
  if (/^https:\/\/((www|t)\.)?snapchat\.com\//i.test(url)) return snapchat(url, res);
  if (!/^https:\/\/([a-z]+\.)?tiktok\.com\//i.test(url))
    return res.status(400).json({ error: 'Please paste a valid TikTok, Instagram or Snapchat link.' });
  try {
    const r = await fetch('https://www.tikwm.com/api/', {
      method: 'POST',
      body: new URLSearchParams({ url, hd: '1' })
    });
    const { data } = await r.json();
    const full = u => (u ? new URL(u, 'https://www.tikwm.com').href : '');
    if (data?.images?.length) {
      const items = data.images.map((u, i) => ({ label: `Download photo ${i + 1}`, url: full(u), type: 'jpg' }));
      return res.json({ title: data.title || 'TikTok photos', cover: full(data.cover), items, music: full(data.music) });
    }
    if (!data || !(data.hdplay || data.play))
      return res.status(404).json({ error: 'Video not found. Check that the video is public.' });
    res.json({
      title: data.title || 'TikTok video',
      cover: full(data.cover),
      hd: full(data.hdplay),
      sd: full(data.play),
      music: full(data.music)
    });
  } catch {
    res.status(502).json({ error: 'The server is busy. Please try again shortly.' });
  }
}
