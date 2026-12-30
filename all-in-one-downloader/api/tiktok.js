const proxied = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/;

export const config = { maxDuration: 300 };

async function apify(actor, input) {
  const r = await fetch(`https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?maxTotalChargeUsd=1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.APIFY_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input)
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(`Apify ${r.status}: ${e.error?.message || 'request failed'}`);
  }
  return (await r.json())[0];
}

async function youtube(url, quality, res) {
  const q = ['1080', '720', '480', '360'].includes(quality) ? quality : '720';
  const id = url.match(/(?:youtu\.be\/|[?&]v=|\/(?:shorts|live|embed)\/)([\w-]{11})/)?.[1];
  if (id) url = 'https://www.youtube.com/watch?v=' + id;
  try {
    const d = await apify('samuel_fan~youtube-videos-downloader-v3', { urls: [url], quality: q, format: 'mp4' });
    if (!d?.download_url) {
      console.error('YouTube result:', JSON.stringify(d));
      return res.status(404).json({ error: 'This YouTube video could not be downloaded. ' + (d?.error || d?.message || '') });
    }
    res.json({
      title: d.title || 'YouTube video',
      items: [{ label: `Download ${d.actual_quality || q + 'p'} video`, url: d.download_url, type: 'mp4', direct: true }]
    });
  } catch (e) {
    console.error('YouTube:', e);
    res.status(502).json({ error: 'YouTube download failed. ' + e.message });
  }
}

async function snapchat(url, res) {
  try {
    url = url.split(/[?#]/)[0];
    const d = await apify('crawlerbros~snapchat-spotlight-video-downloader', { spotlightUrls: [url] });
    if (!d?.videoUrl) {
      console.error('Snapchat result:', JSON.stringify(d));
      return res.status(404).json({ error: 'Video not found. Only public Snapchat Spotlight videos work. ' + (d?.error || '') });
    }
    res.json({ title: 'Snapchat video', cover: d.thumbnailUrl || '', items: [{ label: 'Download video', url: d.videoUrl, type: 'mp4' }] });
  } catch (e) {
    console.error('Snapchat:', e);
    res.status(502).json({ error: 'Snapchat download failed. ' + e.message });
  }
}

function sendInstagram(res, media) {
  const items = media.map((m, i) => ({
    label: `Download ${m.video ? 'video' : 'photo'}${media.length > 1 ? ' ' + (i + 1) : ''}`,
    url: m.url,
    type: m.video ? 'mp4' : 'jpg',
    direct: !proxied.test(new URL(m.url).hostname)
  }));
  res.json({ title: 'Instagram media', cover: media[0].thumbnail || '', items });
}

// Backup: Apify's official Instagram scraper (handles photo and carousel posts)
async function instagramBackup(url) {
  const d = await apify('apify~instagram-scraper', { directUrls: [url], resultsType: 'posts', resultsLimit: 1 });
  if (!d) return [];
  const posts = d.childPosts?.length ? d.childPosts : d.images?.length ? d.images.map(u => ({ displayUrl: u })) : [d];
  return posts
    .map(p => ({ video: !!p.videoUrl, url: p.videoUrl || p.displayUrl, thumbnail: p.displayUrl }))
    .filter(m => m.url);
}

async function instagram(url, res) {
  // Remove ?igsh=, ?img_index= and username prefixes from post links
  const post = url.match(/instagram\.com\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]+)/i);
  if (post) url = `https://www.instagram.com/${post[1].toLowerCase().replace('reels', 'reel')}/${post[2]}/`;
  const token = process.env.APIFY_TOKEN;
  if (!token) return res.status(500).json({ error: 'Instagram is not set up yet: APIFY_TOKEN is missing.' });
  try {
    const r = await fetch('https://snapinsta--instagram-downloader-api.apify.actor/api/download', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url })
    });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.media?.length)
      return sendInstagram(res, d.media.map(m => ({
        video: String(m.fileType).startsWith('video') || /\.mp4(\?|$)/.test(m.url),
        url: m.url,
        thumbnail: m.thumbnail
      })));
    console.error('Instagram main service:', r.status, JSON.stringify(d));
  } catch (e) {
    console.error('Instagram main service:', e);
  }
  try {
    const media = await instagramBackup(url);
    if (!media.length) return res.status(404).json({ error: 'Media not found. Check that the post is public.' });
    sendInstagram(res, media);
  } catch (e) {
    console.error('Instagram backup:', e);
    res.status(502).json({ error: 'Instagram download failed. ' + e.message });
  }
}

export default async function handler(req, res) {
  const url = String(req.query.url || '').trim();
  if (/^https:\/\/(www\.)?instagram\.com\//i.test(url)) return instagram(url, res);
  if (/^https:\/\/((www|m)\.)?(youtube\.com|youtu\.be)\//i.test(url)) return youtube(url, req.query.q, res);
  if (/^https:\/\/((www|t)\.)?snapchat\.com\//i.test(url)) return snapchat(url, res);
  if (!/^https:\/\/([a-z]+\.)?tiktok\.com\//i.test(url))
    return res.status(400).json({ error: 'Please paste a valid TikTok, Instagram, YouTube or Snapchat link.' });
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
