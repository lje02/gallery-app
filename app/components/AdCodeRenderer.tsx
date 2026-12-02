'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';

// 广告代码放进沙箱 iframe 里跑，而不是直接 innerHTML 到主页面。
//
// 原来的做法下，广告联盟（或它的供应链）的脚本和本站同源：超级管理员在同一个浏览器
// 里浏览前台时，脚本可以直接 fetch('/api/monkey/...')，浏览器会自动带上 admin_session，
// 等于广告商拿到了后台操作权限。
//
// 现在用 srcdoc + sandbox（故意不加 allow-same-origin）：iframe 是 opaque origin，
//   - 读不到父页面 DOM、localStorage、cookie
//   - 发给本站的请求是跨站请求，不会带 admin_session（cookie 是 SameSite=Lax）
// 仍然允许 allow-scripts（广告要跑脚本）和 allow-popups（点击广告能新开页面）。
//
// ⚠ 兼容性：个别联盟（如依赖父页面域名校验的 AdSense 类代码）在 opaque origin 下可能
// 不出广告。遇到这种，不要给这里加 allow-same-origin（srcdoc 的同源就是本站，等于白做），
// 而是把广告框架页部署到独立域名（如 ads.example.com），这里改成 src 指过去。
const SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';
const DEFAULT_HEIGHT = 250;
const MAX_HEIGHT = 1200;

// iframe 里的小脚本：把内容高度用 postMessage 报告给父页面，父页面据此调整 iframe 高度。
function buildSrcDoc(code: string, frameId: string) {
  const reporter =
    '(function(){var id=' +
    JSON.stringify(frameId) +
    ';function send(){try{parent.postMessage({__adFrame:id,h:Math.ceil(document.body.scrollHeight)},"*");}catch(e){}}' +
    'document.addEventListener("DOMContentLoaded",function(){send();if(typeof ResizeObserver!=="undefined"){new ResizeObserver(send).observe(document.body);}});' +
    'window.addEventListener("load",send);})();';

  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<base target="_blank">' +
    '<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style>' +
    '<script>' + reporter + '</script>' +
    '</head><body>' + code + '</body></html>'
  );
}

export default function AdCodeRenderer({
  code,
  initialHeight = DEFAULT_HEIGHT,
}: {
  code: string;
  initialHeight?: number;
}) {
  const frameId = useId();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(initialHeight);
  const srcDoc = useMemo(() => buildSrcDoc(code, frameId), [code, frameId]);

  useEffect(() => {
    function onMessage(e: MessageEvent) {
      // 只认自己这个 iframe 发来的消息（opaque origin 的 e.origin 是 'null'，不能靠 origin 判断）
      if (e.source !== iframeRef.current?.contentWindow) return;
      const d = e.data as { __adFrame?: unknown; h?: unknown } | null;
      if (!d || typeof d !== 'object' || d.__adFrame !== frameId) return;
      if (typeof d.h !== 'number' || !Number.isFinite(d.h)) return;
      setHeight(Math.min(Math.max(Math.ceil(d.h), 0), MAX_HEIGHT));
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameId]);

  if (!code?.trim()) return null;

  return (
    <iframe
      ref={iframeRef}
      title="广告"
      sandbox={SANDBOX}
      srcDoc={srcDoc}
      scrolling="no"
      style={{ display: 'block', width: '100%', height, border: 0 }}
    />
  );
}
