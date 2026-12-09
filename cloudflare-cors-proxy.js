// ========================================
// CORS API 代理 (Cloudflare Workers)
// ========================================
// 用于中转无法直接访问的视频资源站
// 
// 部署步骤:
// 1. 登录 https://dash.cloudflare.com
// 2. 进入 Workers & Pages → 创建 Worker
// 3. 将此文件内容粘贴到编辑器
// 4. 保存并部署
// 5. 复制 Worker URL 到 .env 中的 CORS_PROXY_URL
// ========================================

export default {
    async fetch(request, env, ctx) {
        return handleRequest(request, ctx);
    }
}

// CORS 响应头
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS, HEAD',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range',
    'Access-Control-Max-Age': '86400',
}

// 需要排除的响应头（这些头会影响流式传输）
const EXCLUDE_HEADERS = new Set([
    'content-encoding',
    'transfer-encoding',
    'connection',
    'keep-alive'
])

async function handleRequest(request, ctx) {
    // 处理 CORS 预检请求
    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const reqUrl = new URL(request.url);
    const targetUrlParam = reqUrl.searchParams.get('url');

    // 健康检查
    if (reqUrl.pathname === '/health') {
        return new Response('OK', { status: 200, headers: CORS_HEADERS });
    }

    // 必须有 url 参数
    if (!targetUrlParam) {
        return new Response(getHelpPage(reqUrl.origin), {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8', ...CORS_HEADERS }
        });
    }

    // nofilter=1:只做 CORS + URL 重写,不做去广告(前端在"过滤后清单为空/不可播"时的兜底通道;
    //   子清单链接会继承该参数,整条播放链都不过滤)
    const noFilter = reqUrl.searchParams.get('nofilter') === '1';
    return handleProxyRequest(request, targetUrlParam, reqUrl.origin, noFilter, ctx);
}

async function handleProxyRequest(request, targetUrlParam, currentOrigin, noFilter, ctx) {
    // 防止递归调用
    if (targetUrlParam.startsWith(currentOrigin)) {
        return errorResponse('Loop detected: self-fetch blocked', 400);
    }

    // 验证 URL 格式
    if (!/^https?:\/\//i.test(targetUrlParam)) {
        return errorResponse('Invalid target URL', 400);
    }

    let targetURL;
    try {
        targetURL = new URL(targetUrlParam);
    } catch {
        return errorResponse('Invalid URL format', 400);
    }

    try {
        // 构建代理请求头 - 伪装成正常浏览器请求
        const headers = new Headers();

        // 设置 Referer 和 Origin 为目标域名（很多服务器会检查这个）
        headers.set('Referer', targetURL.origin + '/');
        headers.set('Origin', targetURL.origin);

        // 设置常见的浏览器 User-Agent
        headers.set('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

        // 复制客户端的关键请求头(播放器拉清单的 Accept 标记不往上游带,见 playerFetch:上游看到的和以前一样是 */*)
        const copyHeaders = ['range', 'accept', 'accept-language'];
        copyHeaders.forEach(h => {
            const val = request.headers.get(h);
            if (val && !(h === 'accept' && playerFetch(request))) headers.set(h, val);
        });

        // 设置 Accept 头（如果客户端没有提供）
        if (!headers.has('accept')) {
            headers.set('Accept', '*/*');
        }

        const proxyRequest = new Request(targetURL.toString(), {
            method: request.method,
            headers: headers,
            body: request.method !== 'GET' && request.method !== 'HEAD'
                ? await request.arrayBuffer()
                : undefined,
        });

        // 设置超时 (20秒，视频流需要更长时间)
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 20000);
        let response = await fetch(proxyRequest, { signal: controller.signal });
        clearTimeout(timeoutId);

        // 📊 诊断日志(wrangler tail 可见)：只对失败请求打点(不刷屏成功的 .ts 分段)。
        //    server=cloudflare + 403 ⇒ 上游本身在 CF 后面、在封你 worker 的 IP(换头救不了)；404 ⇒ 链接失效/被按 IP 拒。
        if (!response.ok) {
            console.log(`[proxy] ${request.method} ${targetURL.host}${targetURL.pathname} first=${response.status} server=${response.headers.get('server') || '-'} cf-cache=${response.headers.get('cf-cache-status') || '-'} ct=${response.headers.get('content-type') || '-'}`);
        }

        // 🔁 防盗链回退：部分 CDN 带"外来 Referer/Origin"反而被拒(常见 403，也有用 404/401 隐藏的)。
        //    失败时去掉 Referer/Origin 再拉一次(仅 GET/HEAD、仅在失败时；成功才采用，否则保留首次结果)。
        //    注意：对"封 Cloudflare/境外 IP"的源无效(那是 IP 问题，换头救不了)，但能多救回"仅因 Referer 被拒"的源。
        if ([401, 403, 404, 451].includes(response.status) &&
            (request.method === 'GET' || request.method === 'HEAD')) {
            const retryHeaders = new Headers(headers);
            retryHeaders.delete('Referer');
            retryHeaders.delete('Origin');
            const retryController = new AbortController();
            const retryTimeoutId = setTimeout(() => retryController.abort(), 20000);
            try {
                const retryResp = await fetch(
                    new Request(targetURL.toString(), { method: request.method, headers: retryHeaders }),
                    { signal: retryController.signal }
                );
                console.log(`[proxy] ${targetURL.host}${targetURL.pathname} noRefererRetry status=${retryResp.status} adopted=${retryResp.ok}`);
                if (retryResp.ok) response = retryResp;
            } catch (e) { console.log(`[proxy] ${targetURL.host}${targetURL.pathname} noRefererRetry threw ${e.name}`); /* 保留首次响应交给前端自动换源 */ }
            clearTimeout(retryTimeoutId);
        }

        // 构建响应头 - 先复制目标服务器的响应头，但排除 CORS 相关的头
        const responseHeaders = new Headers();

        // 需要排除的头（这些会影响 CORS 或传输）
        const excludeHeaders = new Set([
            'access-control-allow-origin',
            'access-control-allow-methods',
            'access-control-allow-headers',
            'access-control-expose-headers',
            'access-control-max-age',
            'access-control-allow-credentials',
            'content-encoding',
            'transfer-encoding',
            'connection',
            'keep-alive'
        ]);

        // 复制目标服务器的响应头（排除 CORS 相关）
        for (const [key, value] of response.headers) {
            if (!excludeHeaders.has(key.toLowerCase())) {
                responseHeaders.set(key, value);
            }
        }

        // 最后设置我们的 CORS 头（覆盖任何已有的）
        for (const [key, value] of Object.entries(CORS_HEADERS)) {
            responseHeaders.set(key, value);
        }

        // 检查是否是 m3u8 文件，如果是则重写里面的 URL
        const contentType = response.headers.get('content-type') || '';
        const isM3u8 = targetURL.pathname.endsWith('.m3u8') ||
            contentType.includes('mpegurl') ||
            contentType.includes('x-mpegurl');

        if (isM3u8 && response.ok) {
            // 读取 m3u8 内容并重写 URL
            const m3u8Content = await response.text();
            // nofilter 模式:代理前缀带上 nofilter=1,让子清单/分段链接也走无过滤通道
            const proxyPrefix = noFilter ? currentOrigin + '/?nofilter=1&url=' : currentOrigin + '/?url=';
            const plan = {};
            let rewrittenContent = noFilter
                ? rewriteNoFilter(m3u8Content, targetURL, proxyPrefix)
                : rewriteM3u8(m3u8Content, targetURL, currentOrigin, plan);
            // 抽片核 PTS 的两件事(核不了 / 超时 / 核不上 → 照今天的规则原样):
            //   ① 拿不准的组(v2.7,plan.verify):规则删掉的组里救回正片、规则留着的组里删掉藏着的插播 —— 带着结论重跑一遍出那个版本;
            //   ② 假断点(v2.5 / 2.6,plan.merge):在①定下的那个版本上,PTS 真连续的标记去掉(①沿正片时钟核过的接缝不再抽片)。
            //   结论按上游清单结构指纹缓存 {k, d, s}:有缓存谁来都直接用(Chrome 也一样拿到救回的正片、不用等)。没缓存时:
            //   原生播放器自己来拉(wantsMerge)→ 当场核,最多等 3 秒;hls.js 播放器来拉(playerFetch,v2.8)→ 照今天的规则马上交、一点不多等,
            //   同一份核对放到后台,核完存结论 —— 下一个来拉的(谁都行)拿干净的;页面自己的 fetch(测速 / 嗅探 / 补测)什么都不做。
            //   同一份清单本 isolate 里同时只核一遍(startMergeRun / liveMergeRun)。?merge=0 = 只用今天的规则(不核、不用缓存)
            if ((plan.merge || plan.verify) && mergeParam(request) !== '0') {
                const key = await mergeCacheKey(currentOrigin, targetURL, m3u8Content);
                const hit = await mergeCacheGet(key);
                const bg = (ctx && typeof ctx.waitUntil === 'function') ? (pr => ctx.waitUntil(pr)) : null;
                let res = null, how = '';
                if (hit) {
                    res = applyRefine(m3u8Content, targetURL, currentOrigin, plan, rewrittenContent, hit);
                    how = 'cached';
                } else if (wantsMerge(request)) {
                    // 最多当场等 MERGE_PROBE_MS:到点先交已经核上的(定组没核完就先交今天的版本);没核完的放到后台(ctx.waitUntil)
                    //   接着核,核完存成完整结论 —— 头一个人只等这几秒,之后谁来都直接用。①②共用一个探片器,同一片只取一次。
                    //   本 isolate 里已经有一遍在核(hls.js 起的后台 / 另一个原生请求)→ 不再起,等那一遍(轮询它的结果),
                    //   结论 {k, d, s} 套到自己这份清单上(分片地址的签名每次拉都不同,不能直接用别人那份输出)
                    const cur = liveMergeRun(key);
                    const run = cur || startMergeRun(key, m3u8Content, targetURL, currentOrigin, plan, rewrittenContent, bg);
                    let r;
                    if (cur) {
                        r = await pollMergeRun(cur, MERGE_PROBE_MS);
                    } else {
                        let waitT;
                        r = await Promise.race([run.finish.catch(() => null), new Promise(rs => { waitT = setTimeout(() => rs(null), MERGE_PROBE_MS); })]);
                        clearTimeout(waitT);
                    }
                    const mine = v => (cur ? applyRefine(m3u8Content, targetURL, currentOrigin, plan, rewrittenContent, v) : null);
                    if (r) {
                        res = mine(r.v) || r;
                        how = (cur ? 'joined run: ' : '') + r.how;
                    } else {
                        const snap = run.job.snapshot();
                        res = mine(snap.v) || snap;
                        how = `${MERGE_PROBE_MS}ms partial${cur ? ' (joined run)' : ''}: ${snap.how}` + (bg || cur ? ', rest in background' : '');
                        // 部分结论只记在本 isolate 内存(不排在没取完的探片后面写 Cache API,3 秒上限才守得住);
                        //   完整结论已经开始写了就不再写,免得 60 秒的部分结论盖掉 24 小时的完整结论
                        if (!run.settled) mergeCachePut(key, snap.v, MERGE_PARTIAL_SEC, true);
                    }
                } else if (bg && playerFetch(request)) {
                    // v2.8:hls.js(网页 / 电视版播放器)来拉:响应照今天的规则马上交,核对整个放到后台(ctx.waitUntil,MERGE_BG_MS 内)。
                    //   本 isolate 里已经有一遍在核 → 不再起;同时在核的清单太多(MERGE_RUNS_MAX)→ 这次不起(下一个来拉的再起)
                    const cur = liveMergeRun(key);
                    const busy = !cur && liveMergeRuns() >= MERGE_RUNS_MAX;
                    if (!cur && !busy) startMergeRun(key, m3u8Content, targetURL, currentOrigin, plan, rewrittenContent, bg, `${targetURL.host}${targetURL.pathname}`);
                    console.log(`[AdFilter] PTS: player fetch, nothing cached → ${cur ? 'already verifying' : busy ? `skipped (${MERGE_RUNS_MAX} runs busy)` : 'verifying in background'}; serving today's list`);
                }
                if (res) {
                    rewrittenContent = res.out;
                    console.log(`[AdFilter] PTS: kept ${res.v.k.length} deleted group(s), dropped ${res.v.d.length} insert(s), merged ${res.v.s.length}/${res.of} DISCONTINUITY (${how})`);
                }
            }

            responseHeaders.set('Content-Type', 'application/vnd.apple.mpegurl');
            responseHeaders.delete('Content-Length'); // 长度已变化

            console.log(`[proxy] ${targetURL.host}${targetURL.pathname} FINAL=${response.status} m3u8=true`);
            return new Response(rewrittenContent, {
                status: response.status,
                statusText: response.statusText,
                headers: responseHeaders
            });
        }

        if (!response.ok) console.log(`[proxy] ${targetURL.host}${targetURL.pathname} FINAL=${response.status} m3u8=false`);
        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: responseHeaders
        });
    } catch (err) {
        const errorMsg = err.name === 'AbortError'
            ? 'Request timeout (20s)'
            : 'Proxy Error: ' + (err.message || '代理请求失败');
        return errorResponse(errorMsg, 502);
    }
}

/**
 * 重写 m3u8 内容：
 * 1. 过滤 SSAI 广告分段（整组移除）
 * 2. 将 URL 改为经过代理的 URL（解决防盗链）
 * 
 * 广告过滤策略（v2.2 from KI）：
 *   - 先提取全局 M3U8 头部标签
 *   - 按 DISCONTINUITY 将分段分成多个"组"
 *   - 广告组特征：3-120秒 且 <15个分段 → 整组移除
 *   - 保留所有非广告组（可能有多个主内容组）
 *   - 🛡️ 保险丝(v2.3→v2.4)："广告"占比 >20% 或过滤后 0 个内容组 → 判定为"切块打包"而非贴片，整份放行不过滤；
 *     任何情况下都绝不输出 0 分片的清单（那会让 hls.js 静默死掉、前端无任何错误可感知）
 *   - v2.4 两类"打包"豁免(2026-10 用 80 份真实清单回归,见 scripts/worker-test.mjs):
 *     ① 场景切块(qwe132456 系:分段全 2.000s、DISCONTINUITY 不规则 146-226 组):候选组的 EXTINF 全等于正片主导时长、
 *        且与正片同 host+目录 → 是正片碎块不是广告(此前每集被删掉约一半)
 *     ② 定长切块(ryplay/dytt/模都 系:每 N 片一个 DISCONTINUITY):整 N 片的组是包装;插播会把某个 N 片组"打断",
 *        只把打断处多出来的组当广告(如尾部 12s 棋牌片尾、中插 17.6s 棋牌片),断开的两截正片保留;
 *        另外"整组都在外来目录(少见目录、且不连成片)"的短组不论位置一律是插播(开头贴片/卡在整 N 边界上的也删)。
 *        定长切块还要求整 N 组占片长 ≥70% —— 防"多条等长小广告背靠背"的 SSAI 广告位冒充切块
 *   - 广告域名后缀(.vip/.top…)只对【不在清单主域名上】的分段生效(比的是注册域 adfg8.vip,不是 v5.adfg8.vip 这种子域)
 *     —— 无尽(adfg8.vip)/稀饭(playxf.top)整片就在这类 CDN 上;且这类"组内单片删除"超过 20% 时一律不删(只删追踪像素)
 *   - ?nofilter=1 → 完全跳过广告判定，只做 CORS/URL 重写（前端兜底通道）
 *   - v2.5 场景切块的假断点:正片碎块之间的 DISCONTINUITY 去掉(iPad / Safari 原生 HLS 每个断点顿一下声音)。
 *     rewriteM3u8 只出计划(plan.merge),handleProxyRequest 按"连成一串"的边界每串抽首尾 2 片核对 PTS 真连续,核上的串才去掉标记,
 *     核不了就原样 —— 见第三步 C 与 verifySceneMerge。nofilter / 直播 / 主清单 / 保险丝放行 都不碰。
 *   - v2.6 删掉插播的接缝也核(前一组末片 vs 后一组首片,正片 PTS 接得上才去标记);只在原生播放器自己来拉清单时当场核
 *     (wantsMerge 看请求头,页面 fetch / hls.js 不等;v2.8 起 hls.js 来拉的在后台核);结论按清单结构指纹缓存 24h(没核完的存 10 分钟),
 *     有缓存谁来都直接用。
 *   - v2.7 拿不准的组按 PTS 定(第三步 A'):规则删掉的组若节奏像正片(rescue)、场景切块里规则留着的 ≤120s 非整片组(hidden),
 *     出核对计划 plan.verify;verifyRun 沿正片时钟核,decided = { keep, drop }(原清单组下标)带回来重跑一遍出另一份清单,
 *     decided.cont(核对时顺带核过的接缝)让那一版的去假断点少抽几片。decided 只对当前仍是 rescue / hidden 的组生效
 *     (缓存里的旧下标对不上就不管)。结论和去掉的标记一起按清单指纹缓存 {k, d, s},见 applyRefine / startRefine。
 *   - v2.8 hls.js 播放器来拉、还没有结论的清单也核:以前只有原生播放器会触发核对,电脑 Chrome / 电视盒子(hls.js)没人用 iPad
 *     看过的集永远拿今天的版本(场景切块 450-480 个假标记、hls.js 在上面拉长时间轴;v2.7 救回的正片 / 删掉的插播也拿不到)。
 *     现在 hls.js 来拉时响应照今天的规则马上交(一点不多等),同一份核对(startMergeRun,和原生播放器同一套 startRefine / 探片器 /
 *     缓存)放到 ctx.waitUntil 后台,核完存结论,下一个来拉的谁都拿干净的。怎么认出 hls.js 见 playerFetch(播放器拉清单时打的
 *     Accept 标记;测速 / 嗅探这些页面 fetch 不带,不会每条线路都核一遍)。同一份清单本 isolate 里同时只核一遍(原生播放器来拉时
 *     有一遍在跑就等那一遍),hls.js 起的后台核对同时最多 MERGE_RUNS_MAX 遍。nofilter / ?merge=0 / 直播 / 加密 / fMP4 / 保险丝放行
 *     这些不出计划的照旧不碰。缓存是 caches.default(同机房)+ isolate 内存:"下一个人拿干净的"只在同一机房成立。
 */
function rewriteM3u8(content, baseUrl, proxyOrigin, plan, decided) {
    const baseOrigin = baseUrl.origin;
    const basePath = baseUrl.pathname.substring(0, baseUrl.pathname.lastIndexOf('/') + 1);
    const lines = content.split('\n');

    // ===== 检查是否是主播放列表（含 #EXT-X-STREAM-INF）=====
    // 主播放列表不包含广告分段，只做 URL 重写
    const hasStreamInf = lines.some(l => l.trim().startsWith('#EXT-X-STREAM-INF'));
    if (hasStreamInf) {
        return rewriteMasterPlaylist(lines, baseOrigin, basePath, proxyOrigin);
    }

    // ===== 子播放列表：过滤广告 =====

    // 📺 直播(滑动窗口,无 #EXT-X-ENDLIST):时长启发式对滑窗毫无意义(窗口边缘常有 DISCONTINUITY 切出的小组会被
    //    当广告删掉),且过滤路径会硬加 ENDLIST 把直播变成 VOD(hls.js 不再刷新清单,几分钟后播完停住)。直播只改 URL。
    if (!lines.some(l => l.trim() === '#EXT-X-ENDLIST')) {
        return rewriteUrlsOnly(lines, baseOrigin, basePath, proxyOrigin);
    }

    // 第一步：提取全局头部标签（在第一个 #EXTINF 或 #EXT-X-DISCONTINUITY 之前的标签）
    const globalHeaders = [];
    let bodyStartIdx = 0;

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('#EXTINF:') || trimmed === '#EXT-X-DISCONTINUITY') {
            bodyStartIdx = i;
            break;
        }
        // 跳过广告相关元标签
        if (trimmed.startsWith('#EXT-X-CUE') || trimmed.startsWith('#EXT-X-DATERANGE') ||
            trimmed.startsWith('#EXT-X-SCTE35')) {
            continue;
        }
        if (trimmed === '#EXT-X-ENDLIST') continue;
        if (trimmed === '' && i < 3) { globalHeaders.push(lines[i]); continue; }
        if (trimmed.startsWith('#') || trimmed === '') {
            globalHeaders.push(lines[i]);
        }
        bodyStartIdx = i + 1;
    }

    // 第二步：按 DISCONTINUITY 分组(每组额外记下各分段时长 durs 与"host+目录" locs,供下面的打包豁免判定;
    //    discLines = 这组前面那几行 DISCONTINUITY 的行号,供下面"去掉假断点"用)
    const groups = [];
    const newGroup = () => ({ segments: [], duration: 0, segCount: 0, durs: [], locs: [], discLines: [] });
    let currentGroup = newGroup();

    for (let i = bodyStartIdx; i < lines.length; i++) {
        const trimmed = lines[i].trim();

        // 跳过广告元标签
        if (trimmed.startsWith('#EXT-X-CUE-OUT') || trimmed.startsWith('#EXT-X-CUE-IN') ||
            trimmed.startsWith('#EXT-X-CUE') || trimmed.startsWith('#EXT-X-DATERANGE') ||
            trimmed.startsWith('#EXT-X-SCTE35')) {
            continue;
        }

        // DISCONTINUITY → 推入当前组，开始新组
        if (trimmed === '#EXT-X-DISCONTINUITY') {
            if (currentGroup.segCount > 0) {
                groups.push(currentGroup);
                currentGroup = newGroup();
            }
            currentGroup.discLines.push(i);
            continue;
        }

        // ENDLIST → 跳过（最后统一加）
        if (trimmed === '#EXT-X-ENDLIST') continue;

        // EXTINF → 分段
        if (trimmed.startsWith('#EXTINF:')) {
            const durMatch = trimmed.match(/#EXTINF:([\d.]+)/);
            const dur = durMatch ? parseFloat(durMatch[1]) : 0;
            currentGroup.duration += dur;
            currentGroup.segCount++;
            currentGroup.durs.push(dur);
            currentGroup.segments.push(lines[i]);
            // 下一行是 URL
            if (i + 1 < lines.length) {
                i++;
                currentGroup.segments.push(lines[i]);
                const u = lines[i].trim();
                currentGroup.locs.push(u && !u.startsWith('#') ? segLocation(resolveUrl(u, baseOrigin, basePath)) : null);
            } else {
                currentGroup.locs.push(null);
            }
            continue;
        }

        // 空行或其他标签 → 放入当前组
        if (trimmed !== '') {
            currentGroup.segments.push(lines[i]);
        }
    }

    // 最后一组
    if (currentGroup.segCount > 0) {
        groups.push(currentGroup);
    }
    // oi = 原清单里的组序号:判"两组在原清单里紧挨着"用
    groups.forEach((g, gi) => { g.oi = gi; });

    // 如果只有一组或无组，不需要过滤
    if (groups.length <= 1) {
        return rewriteUrlsOnly(lines, baseOrigin, basePath, proxyOrigin);
    }

    // 第三步：过滤广告组（基于 DISCONTINUITY 分组）
    // 广告特征：3-120秒 且 <15个分段 —— 这是唯一的"判广告"规则(⚠ 别改成"只删异 host 组":国内站广告多是同 host
    // 相对路径,那样会一个都删不掉,v1.1.74 踩过);下面的 A/B 只做"豁免"(把确定是正片包装的组排除在外),只会少删不会多删。
    const looksLikeAd = g => g.duration >= 3 && g.duration <= 120 && g.segCount < 15;

    // 正片画像:主 host+目录(按分段数)与主导分段时长(按累计时长,toFixed(3) 归并 2.000000/2.0 之类写法)
    const locCount = {}, hostCount = {}, durTotal = {};
    for (const g of groups) {
        for (let k = 0; k < g.durs.length; k++) {
            const loc = g.locs[k];
            if (loc) {
                locCount[loc.dir] = (locCount[loc.dir] || 0) + 1;
                hostCount[loc.host] = (hostCount[loc.host] || 0) + 1;
            }
            const dk = g.durs[k].toFixed(3);
            durTotal[dk] = (durTotal[dk] || 0) + g.durs[k];
        }
    }
    const mainDir = topKey(locCount);
    const mainHost = topKey(hostCount);
    const domDur = parseFloat(topKey(durTotal) || '0');

    // 豁免 B①「场景切块」(qwe132456.cc 系:最大/最新/OK/闪电/快车/牛牛/鸭鸭…):整集每片都是 2.000s,却按镜头切出
    //    146-226 个不规则 DISCONTINUITY 组,3-28s 的组占片长 49-59% → 旧规则把将近一半正片当广告删掉(2837s→1437s),
    //    恰好过半的那些集又被 50% 保险丝整份放行 —— 同一部剧有的集正常、有的集"跳着播"。真实插播的分段时长是另一个
    //    编码器的节奏(5,5,5,2.567 / 3,3,5,3,3,0.64 / 4.87,3.33,5.6…)或在另一个 host/目录(…/adjump/…),
    //    所以"每片都等于正片主导时长 且 与正片同 host+目录"的组一定是正片碎块。全集最后一组的最后一片允许更短
    //    (编码余数,如 2,2,2,2,1.24 —— 片尾字幕)。反例 wsyzy:同目录但 2.1,2,2,1.967,1.933,1.767 的 12s 棋牌片照删。
    const exactRhythm = (g, isLastGroup) => domDur > 0 &&
        g.durs.every((d, k) => Math.abs(d - domDur) < 0.002 ||
            (isLastGroup && k === g.durs.length - 1 && d < domDur));
    const isScenePiece = (g, isLastGroup) => exactRhythm(g, isLastGroup) && !!mainDir &&
        g.locs.every(l => l && l.dir === mainDir);

    // 豁免 B②「定长切块」(ryplay 系 v2.3 事故那种:每 N 片一个 DISCONTINUITY;如意/模都/dytt 都是):≥70% 的组恰好 N 片
    //    (或 N 的整数倍)→ 这些组全是包装。插播会"打断"某个 N 片组:断点前后各剩一截(片数不是 N 的倍数),中间夹着广告组。
    //    对每一段连续的"非整 N"组:若首尾两截片数相加凑成整 N(模都 黑袍:7|9|13、4|9|16 → 中间 9 片 17.6s 棋牌片)→
    //    只删中间;否则首组是被打断的正片(或全集最后的余数组)、其后的才是插播(如意 每集尾:4,4,4,1 片尾字幕 | 4,5.48,2.68
    //    720p 星云棋牌;dytt:4 | 3,2 中插)。单独一个非整 N 组(如 6 片)视为正片。开头的连续段不动(没有证据,宁可少删)。
    const segHist = {};
    for (const g of groups) segHist[g.segCount] = (segHist[g.segCount] || 0) + 1;
    const chunkN = parseInt(topKey(segHist) || '0', 10);
    const regular = g => chunkN > 0 && g.segCount % chunkN === 0;
    // 整 N 组还必须扛起大部分片长(≥70%):只数组数的话,经典 SSAI 的"广告位 = 几条等长小广告背靠背"(如 5 个广告位 × 3 条 ×
    //    3 片)组数一多就会冒充成"每 3 片切块",N 被定成广告片长 → 所有广告组都算包装、一个都不删。真切块(如意/dytt/模都/
    //    v2.3 事故)整 N 组都占片长 90%+,广告位只占 ~5%。
    let regDur = 0, allDur = 0;
    for (const g of groups) { allDur += g.duration; if (regular(g)) regDur += g.duration; }
    const chunkMode = groups.length >= 10 && chunkN >= 2 && segHist[chunkN] / groups.length >= 0.7 &&
        allDur > 0 && regDur / allDur >= 0.7;
    const chunkAd = new Array(groups.length).fill(false);
    // 定长切块里的"外来短组":整组分段都在【少见目录】(不是主目录、该目录占片长 <10%、且没有连续两组都落在它里面)→ 插播,
    //    不论它在开头(贴片)、卡在整 N 边界上、还是单独一个非整 N 组 —— 切块包装永远在正片目录里(模都 黑袍:广告在
    //    bf.modujx15.com/…/CXADHDMP/,正片在 bf.modujx11.com)。上面那条"打断"启发式管不到这些位置。
    //    "少见 + 不连片"是防按目录分桶的 CDN(/0000/ /0001/ …):正片桶要么占比大、要么连续好几组都在里面,不会被误删。
    const dirDur = {}, dirRun = {};
    const soleDir = g => {
        const d0 = g.locs[0] && g.locs[0].dir;
        return d0 && g.locs.every(l => l && l.dir === d0) ? d0 : '';
    };
    if (chunkMode && mainDir) {
        for (let gi = 0; gi < groups.length; gi++) {
            const g = groups[gi];
            for (let k = 0; k < g.durs.length; k++) {
                const l = g.locs[k];
                if (l) dirDur[l.dir] = (dirDur[l.dir] || 0) + g.durs[k];
            }
            const d = soleDir(g);
            if (d && gi > 0 && soleDir(groups[gi - 1]) === d) dirRun[d] = true;
        }
    }
    const foreignGroup = g => {
        if (!chunkMode || !mainDir) return false;
        const d = soleDir(g);
        return !!d && d !== mainDir && !dirRun[d] && (dirDur[d] || 0) < allDur * 0.1;
    };
    if (chunkMode) {
        let i = 0;
        while (i < groups.length) {
            if (regular(groups[i])) { i++; continue; }
            let j = i;
            while (j + 1 < groups.length && !regular(groups[j + 1])) j++;
            if (i > 0) {
                let hi = j;
                if (j - i >= 2 && (groups[i].segCount + groups[j].segCount) % chunkN === 0) hi = j - 1;
                for (let k = i + 1; k <= hi; k++) chunkAd[k] = looksLikeAd(groups[k]);
            }
            i = j + 1;
        }
    }

    const keptGroups = [];
    let adsRemoved = 0;
    let adDuration = 0;
    let totalDuration = 0;
    let exempted = 0;

    // 先按上面的规则定"今天的结论"(baseAd),再看 PTS 核对的结论(decided)要不要改
    const lastGi = groups.length - 1;
    for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi];
        if (chunkMode) {
            g.baseAd = chunkAd[gi] || (looksLikeAd(g) && foreignGroup(g));
            if (!g.baseAd && looksLikeAd(g)) exempted++;
        } else {
            g.baseAd = looksLikeAd(g);
            if (g.baseAd && isScenePiece(g, gi === lastGi)) { g.baseAd = false; exempted++; }
        }
    }

    // 第三步 A':拿不准的组 —— 规则只看清单,有两类它判错、只有分片里的 PTS 说得清(v2.7,2026-12-01 普查):
    //    ① 被删的正片(rescue):qwe132456 系(最大/最大点播/闪电/OK/快车/牛牛/鸭鸭)每集 15-20 分钟那段有 150-166 片改从
    //       yyvNN.qwe132456.cc 出(主 host 是 snvNN.tscjzy.com),节奏同样一片 2.000s、画面是正片(顶上烧了条横幅)、PTS 和两边
    //       正片一帧不差 —— 只因 host 不同不算场景碎块,<15 片的被当插播删掉,每集少 106-184s 正片(删出来的接缝还是真跳变)。
    //       非凡:最后一段插播之后的正片尾巴只有 9-14 片(33-53s),同样被删。这类组的分段节奏和正片一样(含正片主导时长)。
    //    ② 漏掉的插播(hidden):同一后端真插播是 15-22 片、29-44s 的棋牌片(15×2 + 0.08 / 1.28 尾片,也有整 22×2.000 的,
    //       都在 yyv host),≥15 片所以规则留着它。它自带时间轴(PTS 从 ~1.48s 重启),两边正片跨过它接得严丝合缝。
    //    核对办法见 verifyRun(沿正片时钟走一遍);核不了(超时 / 还没有核完的结论:hls.js 头一次来拉、页面 fetch)→ 照今天的规则。
    //    rescue 只要"分段节奏像正片"(含 ≥2 片正片主导时长;1 片的组那一片就得是)—— 非凡插播 4.867,3.333,5.6… 只含 1 片;
    //    hidden 只在场景切块的清单里找:≤120s、又不是"主目录里的整 2.000s 碎块"的组(yyv 上那几组长的正片也算,核了才知道),首尾组不算。
    const sceneMode = !chunkMode && exempted >= 5;
    const domN = g => g.durs.reduce((n, d) => n + (Math.abs(d - domDur) < 0.002 ? 1 : 0), 0);
    const rescueCand = gi => !chunkMode && domDur > 0 && groups[gi].baseAd && domN(groups[gi]) >= Math.min(2, groups[gi].segCount);
    const hiddenCand = gi => sceneMode && gi > 0 && gi < lastGi && !groups[gi].baseAd &&
        groups[gi].duration >= 3 && groups[gi].duration <= HIDDEN_AD_MAX_SEC && !isScenePiece(groups[gi], false);
    let rescued = 0, dropped = 0;
    for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi];
        totalDuration += g.duration;
        let isAd = g.baseAd;
        if (decided && decided.keep && decided.keep.has(gi) && rescueCand(gi)) { isAd = false; rescued++; }
        else if (decided && decided.drop && decided.drop.has(gi) && hiddenCand(gi)) { isAd = true; dropped++; }

        if (isAd) {
            adsRemoved++;
            adDuration += g.duration;
        } else {
            keptGroups.push(g);
        }
    }
    if (exempted > 0) {
        console.log(`[AdFilter] ${chunkMode ? `chunk packaging (every ${chunkN} segs)` : `scene-cut packaging (${domDur}s segs)`}: ${exempted} short group(s) kept as content`);
    }
    if (rescued || dropped) {
        console.log(`[AdFilter] PTS-verified: ${rescued} deleted group(s) kept as content, ${dropped} inserted group(s) removed`);
    }

    // 🚨 "均匀切块"不是广告 —— 事故根因(2026-08 生产实测):部分资源站(如 ryplay17 系)开始把整集按【每 5 个分段
    //    一个 #EXT-X-DISCONTINUITY】打包(1724 分片/345 组,每组 ~20s,零广告),上面的时长规则会把【所有】组都判成
    //    广告 → 输出一份只剩头部、一个 EXTINF 都没有的"合法"m3u8 → hls.js 只报一个非致命 levelEmptyError 然后
    //    永远静默(readyState 0、无 fragment 请求、不触发 <video>.error) → 播放器停在 00:00、点播放没反应、
    //    console 干净 → 前端分诊拿 master 探测又看到 #EXTM3U 判"代理正常"再重试 → 每个源白等 14s+8s 才换下一个,
    //    用户体验就是"所有资源站都播不了"。真实 SSAI 广告只占整集很小一部分(实测 ffzy 4 组/74s、ikun 7 组/123s,
    //    均 <2%);一旦"广告"占比过半、或过滤后一个内容组都不剩,说明这份清单根本不是"正片+贴片"结构,过滤规则不适用,
    //    必须整份保留(宁可有广告也不能没画面)。
    //    v2.4:阈值 50% → 20%。2026-10 审计 80 份清单里真实插播最多 5%(其余 0.6-2.2%),而场景切块正好卡在 49-59%,
    //    50% 这条线等于让一半剧集被砍半;20% 留了 4 倍余量,上面的豁免没认出来的新打包方式也会被这里兜住。
    const adShare = totalDuration > 0 ? adDuration / totalDuration : 0;
    if (adsRemoved > 0 && (keptGroups.length === 0 || adShare > 0.2)) {
        console.log(`[AdFilter] SKIP: ${adsRemoved}/${groups.length} groups look like ads (${adDuration.toFixed(0)}s / ${totalDuration.toFixed(0)}s = ${(adShare * 100).toFixed(0)}%) → uniform chunking, not SSAI ads; passing playlist through unfiltered`);
        return rewriteUrlsOnly(lines, baseOrigin, basePath, proxyOrigin);
    }

    // 第三步 A' 的核对计划(只在第一遍出;带着 decided 重跑时不再出):把拿不准的组按"夹在两段确定正片之间"切成一段段(run),
    //    每段抽:前面那段正片的末片(Q)、每个拿不准的组的首片、后面那段正片的首片(R)。确定的插播(规则删、节奏不像正片)不抽。
    //    没有 Q(在片头)的段不核;没有 R(在片尾)的段要有 rescue 才核(hidden 得等后面再有一片对上正片时钟才删)。
    //    加密 / fMP4 抽了也读不出 PTS,不核。
    if (plan && !decided && !chunkMode && !lines.some(l => /^#EXT-X-(KEY|MAP)\b/.test(l.trim()) && !/METHOD=NONE/.test(l))) {
        const anchor = gi => !groups[gi].baseAd && !hiddenCand(gi);
        // 片首 / 片末那片:跳过 <0.5s 的(追踪像素之类不是 TS);lead = 选中那片在组内的起点,tail = 选中那片起点到组尾
        const firstProbe = gi => {
            const segs = segListOf(groups[gi].segments, baseOrigin, basePath);
            let lead = 0;
            for (const s of segs) { if (s.dur >= 0.5 && /^https?:\/\//i.test(s.url)) return { url: s.url, lead }; lead += s.dur; }
            return null;
        };
        const lastProbe = gi => {
            const segs = segListOf(groups[gi].segments, baseOrigin, basePath);
            let tail = 0;
            for (let k = segs.length - 1; k >= 0; k--) { tail += segs[k].dur; if (segs[k].dur >= 0.5 && /^https?:\/\//i.test(segs[k].url)) return { url: segs[k].url, tail }; }
            return null;
        };
        const runs = [];
        let qi = -1;
        for (let gi = 0; gi < groups.length;) {
            if (anchor(gi)) { qi = gi++; continue; }
            let j = gi;
            while (j < groups.length && !anchor(j)) j++;
            const mid = [];
            for (let k = gi; k < j; k++) mid.push(k);
            const hasR = j < groups.length;
            if (qi >= 0 && (mid.some(rescueCand) || (hasR && mid.some(hiddenCand)))) {
                const q = lastProbe(qi), r = hasR ? firstProbe(j) : null;
                const items = mid.map(k => {
                    const kind = rescueCand(k) ? 'rescue' : hiddenCand(k) ? 'hidden' : 'skip';
                    const p = kind === 'skip' ? null : firstProbe(k);
                    return { oi: k, kind: p || kind === 'skip' ? kind : 'skip', dur: groups[k].duration, url: p ? p.url : '', lead: p ? p.lead : 0 };
                });
                if (q && (!hasR || r) && items.some(it => it.kind !== 'skip')) {
                    const prev = runs[runs.length - 1];
                    let gap = 0;
                    if (prev && prev.r) for (let k = prev.r.oi; k <= qi; k++) if (anchor(k)) gap += groups[k].duration;
                    if (prev && prev.r && gap <= VERIFY_CHAIN_GAP_SEC) {
                        // 和上一段之间只隔着一小截确定的正片 → 接成一段走(那截正片不抽,期望照它的时长往后推),省掉两头各一片;
                        //    中间夹着的确定插播(没出段的)照样 skip
                        for (let k = prev.r.oi; k <= qi; k++) prev.items.push({ oi: k, kind: anchor(k) ? 'anchor' : 'skip', dur: groups[k].duration, url: '', lead: 0 });
                        prev.items.push(...items);
                        prev.r = r ? { oi: j, url: r.url, lead: r.lead } : null;
                    } else {
                        runs.push({ q: { oi: qi, url: q.url, tail: q.tail }, r: r ? { oi: j, url: r.url, lead: r.lead } : null, items });
                    }
                }
            }
            gi = j;
        }
        for (const run of runs) run.stake = run.items.reduce((s, it) => s + (it.kind === 'rescue' || it.kind === 'hidden' ? it.dur : 0), 0);
        // 探片预算:先核"拿不准的秒数"最多的段,一样多的按位置先后;放不下的段从后面截短(截掉的组和 R 照今天的规则,
        //    截短的段没有 R:hidden 要等段内后面有片对上才删),连 Q 加一片都放不下的段不核
        const pick = [], seen = new Set();
        runs.slice().sort((x, y) => (y.stake - x.stake) || (x.q.oi - y.q.oi)).forEach(run => {
            const need = [run.q.url, ...run.items.filter(it => it.url).map(it => it.url), ...(run.r ? [run.r.url] : [])];
            if (seen.size + need.filter(u => !seen.has(u)).length <= VERIFY_PROBES_MAX) {
                need.forEach(u => seen.add(u));
                pick.push(run);
                return;
            }
            const room = new Set(seen);
            if (!room.has(run.q.url)) room.add(run.q.url);
            const items = [];
            for (const it of run.items) {
                if (it.url && !room.has(it.url)) { if (room.size >= VERIFY_PROBES_MAX) break; room.add(it.url); }
                items.push(it);
            }
            if (room.size > VERIFY_PROBES_MAX || !items.some(it => it.url)) return;
            while (items.length && !items[items.length - 1].url) items.pop();   // 截在最后一个抽片的组上
            room.forEach(u => seen.add(u));
            pick.push({ ...run, items, r: null, stake: run.stake, cut: true });
        });
        pick.sort((x, y) => x.q.oi - y.q.oi);
        if (pick.length) plan.verify = { runs: pick, probes: seen.size, of: groups.length };
    }

    // 第三步 B：清理组内嵌入的单条广告/追踪分段
    // 例如：尾部 0.01s 的 unibet666.vip 追踪像素，或中间插入的跨域广告 URL
    // 判定见 inlineDropPlan(先对所有保留组统一算一遍,才能做"删太多就不删"的闸门)
    const inlineSegs = [];
    for (const g of keptGroups) {
        for (let i = 0; i < g.segments.length; i++) {
            const trimmed = g.segments[i].trim();
            if (!trimmed.startsWith('#EXTINF:')) continue;
            const durMatch = trimmed.match(/#EXTINF:([\d.]+)/);
            inlineSegs.push({ dur: durMatch ? parseFloat(durMatch[1]) : 0, url: (i + 1 < g.segments.length) ? g.segments[i + 1].trim() : '' });
        }
    }
    const inlineDrop = inlineDropPlan(inlineSegs, mainHost);
    let inlineIdx = 0;
    for (const g of keptGroups) {
        const cleanedSegments = [];
        for (let i = 0; i < g.segments.length; i++) {
            const line = g.segments[i];
            const trimmed = line.trim();

            // 检查 EXTINF + 下一行 URL 的组合
            if (trimmed.startsWith('#EXTINF:')) {
                const k = inlineIdx++;
                if (inlineDrop[k]) {
                    // 跳过这个 EXTINF 和下一行的 URL
                    adsRemoved++;
                    adDuration += inlineSegs[k].dur;
                    g.inlineDropped = true;
                    i++; // 跳过 URL 行
                    continue;
                }
            }

            cleanedSegments.push(line);
        }
        g.segments = cleanedSegments;
    }

    // 第三步 C：场景切块的假断点(v2.5)。qwe132456 系(纯净/最大/鸭鸭/闪电…同一后端)按镜头切块转码后拼回一条流再切片,
    //    每集 ~140 个 DISCONTINUITY,可标记前后 PTS 一帧不差、音频也是连着的(2026-11-30 抽 3 部剧 18 个断点逐片 ffprobe +
    //    解码比对)。只是每个断点后音频都比画面早 60-78ms 开始 —— Safari / iPad 原生 HLS 在这种断点上会把声音顿一下
    //    (零点几秒,画面照常、不跑同步;WebKit bug 256038 一类),hls.js 按每个 cc 的最早 PTS 重新对齐,所以电脑上没事。
    //    v2.6 删掉插播的接缝(2026-12-01):非凡 / 纯净 / 最大 / ikun / 1080 这类插播自带一条时间轴(PTS 从 1.4s 重启),正片时钟
    //    跨过插播原样接上 —— worker 删掉插播后,接缝两边的正片 PTS 一帧不差,可这里一直照留 DISCONTINUITY:非凡每集固定在
    //    第 6 / 28 分钟各顿一下,纯净每集 1-3 下(2026-12-01 普查 非凡/纯净/魔都/量子/ikun/1080/优质/360 约 20 集,接缝两边
    //    vJump = aJump = 0.000 无一例外,音频照样比画面早 47-78ms)。现在接缝也核:前一组末片 + 后一组首片,后者 PTS = 前者 +
    //    那一片时长 才去标记;时钟架桥(差一个插播长)/ 重启的照留。
    //    定长切块(如意/西瓜/dytt)worker 不碰:每 5-6 片一个标记,只核首尾会把"切成同样块、PTS 重启、正片时钟架桥"的藏身插播
    //    两边也一起去掉;逐组核对要上百个子请求。iOS 上如意 / dytt 由页面的播放前剪插播(adCut,本来就逐组读首片)顺手去掉。
    //    当场核(等着交)只给苹果原生播放器做(见 wantsMerge):hls.js 按每个 cc 重新对齐,多等几百毫秒对它毫无用处;
    //    v2.8 起 hls.js 来拉时不等、在后台核(见 playerFetch)—— 假标记上 hls.js 会把时间轴每分钟拉长 ~0.22s,v2.7 救回的正片也要有结论才拿得到。
    const mergeUnits = (build) => {
        if (!plan || keptGroups.length < 2) return;
        plan.build = build;                  // 缓存命中时按存下的边界下标直接出(不管这次计划里有没有那几个单位)
        plan.of = keptGroups.length - 1;
        if (lines.some(l => /^#EXT-X-(KEY|MAP)\b/.test(l.trim()) && !/METHOD=NONE/.test(l))) return;
        // 每个保留组(删过单片之后)真正输出的分片和它在输出时间轴上的位置:接缝核对要"前一组末片 / 后一组首片"
        let t = 0;
        for (const g of keptGroups) {
            g.segList = segListOf(g.segments, baseOrigin, basePath);
            g.outStart = t;
            g.outDur = g.segList.reduce((s, x) => s + x.dur, 0);
            t += g.outDur;
        }
        // 定长切块(如意 / 西瓜 / dytt:每 5-6 片一个标记,一集 90-110 个,普查逐个核过几乎全是假的):不能只核首尾 ——
        //   如意把插播切成同样的块藏在正片中间,插播自带时间轴、正片时钟跨过它照走,首尾一核"对得上",插播两边的真断点也会被去掉。
        //   所以逐组核:每个边界 = 前一组首片 vs 后一组首片,后者 PTS = 前者 + 前一组时长 才去(插播两边自然核不上,照留)。
        //   相邻边界共用探片,一集约 90-110 片(付费版子请求够用);按播放顺序排,当场等不完的交给后台接着核。
        if (chunkMode) {
            const first = g => ({ url: g.segList[0].url, at: g.outStart });
            const pick = [], seen = new Set();
            for (let gi = 1; gi < keptGroups.length; gi++) {
                const a = keptGroups[gi - 1], b = keptGroups[gi];
                if (!a.segList.length || !b.segList.length) continue;
                const u = { scene: false, group: true, gis: [gi], probes: [first(a), first(b)] };
                if (!u.probes.every(p => /^https?:\/\//i.test(p.url)) || !(u.probes[0].at < u.probes[1].at)) continue;
                const add = u.probes.filter(p => !seen.has(p.url)).length;
                if (seen.size + add > MERGE_GROUP_PROBES_MAX) break;
                u.probes.forEach(p => seen.add(p.url));
                pick.push(u);
            }
            if (pick.length) plan.merge = { n: pick.length, of: keptGroups.length - 1, units: pick, probes: seen.size, build, chunk: true };
            return;
        }
        // 边界 gi(keptGroups[gi] 前面那个标记)分两种:
        //   scene = 原清单紧挨着、两边都是正片碎块、组内没删过单片 —— 连成串的一起核(串首组首片 vs 串尾组首片,2 片管一整串)
        //   local = 其余(删过插播的接缝、不是碎块的相邻组)—— 就地核(前一组末片 vs 后一组首片)
        const kind = [];
        for (let gi = 1; gi < keptGroups.length; gi++) {
            const a = keptGroups[gi - 1], b = keptGroups[gi];
            if (!a.segList.length || !b.segList.length) continue;
            if (b.oi === a.oi + 1) {
                if (!b.discLines.length) continue;
                kind[gi] = (!a.inlineDropped && !b.inlineDropped && isScenePiece(a, false) && isScenePiece(b, b.oi === groups.length - 1)) ? 'scene' : 'local';
            } else {
                kind[gi] = 'local';
            }
        }
        // v2.7:定组核对(verifyRun)沿正片时钟已经核过的接缝 —— 前一组和后一组的首片都对上了正片时钟、中间没有别的正片 ——
        //   不用再抽片,直接算核上(pre)。只认 local 边界(删过插播 / 救回正片的接缝),组内删过单片的不认(输出时间轴变了)
        const pre = new Set();
        const cont = decided && decided.cont;
        if (cont && cont.size) {
            for (let gi = 1; gi < keptGroups.length; gi++) {
                const a = keptGroups[gi - 1], b = keptGroups[gi];
                if (kind[gi] === 'local' && cont.get(b.oi) === a.oi && !a.inlineDropped && !b.inlineDropped) { pre.add(gi); kind[gi] = undefined; }
            }
        }
        // 核对单位:每个 local 边界一个;scene 边界按"连成一串"合成一个(只有 1 个的串当 local 核,就地核更准)。
        //   探片的 at = 它在输出时间轴上的起点:两片 PTS 之差必须等于 at 之差(verifySceneMerge)
        const units = [];
        const firstOf = g => ({ url: g.segList[0].url, at: g.outStart });
        const lastOf = g => { const s = g.segList[g.segList.length - 1]; return { url: s.url, at: g.outStart + g.outDur - s.dur }; };
        for (let gi = 1; gi < keptGroups.length; gi++) {
            if (kind[gi] !== 'scene') continue;
            const u = units[units.length - 1];
            if (u && u.scene && u.gis[u.gis.length - 1] === gi - 1) u.gis.push(gi); else units.push({ scene: true, gis: [gi] });
        }
        for (const u of units) {
            if (u.gis.length === 1) { u.scene = false; kind[u.gis[0]] = 'local'; }
        }
        const out = units.filter(u => u.scene);
        for (const u of out) u.probes = [firstOf(keptGroups[u.gis[0] - 1]), firstOf(keptGroups[u.gis[u.gis.length - 1]])];
        for (let gi = 1; gi < keptGroups.length; gi++) {
            if (kind[gi] === 'local') out.push({ scene: false, gis: [gi], probes: [lastOf(keptGroups[gi - 1]), firstOf(keptGroups[gi])] });
        }
        // 探片预算(每片一个子请求,每个单位 2 片):先核能去掉标记最多的单位(长串),一样多的按位置先后;超出预算的照旧标
        const pick = [];
        const seen = new Set();
        out.filter(u => u.probes.every(p => /^https?:\/\//i.test(p.url)) && u.probes[0].at < u.probes[1].at)
            .sort((x, y) => (y.gis.length - x.gis.length) || (x.gis[0] - y.gis[0]))
            .forEach(u => {
                const add = u.probes.filter(p => !seen.has(p.url)).length;
                if (seen.size + add > MERGE_PROBES_MAX) return;
                u.probes.forEach(p => seen.add(p.url));
                pick.push(u);
            });
        if (!pick.length && !pre.size) return;
        plan.merge = { n: pick.reduce((s, u) => s + u.gis.length, 0), of: keptGroups.length - 1, units: pick, probes: seen.size, build, pre };
    };

    // 如果没有过滤掉任何组，直接做 URL 重写
    if (adsRemoved === 0) {
        // 这条路径没删任何东西:keptGroups 就是原清单的全部组,去掉对应的 DISCONTINUITY 行再走同一个 URL 重写
        mergeUnits((skip) => {
            const drop = new Set();
            for (const gi of skip) for (const li of keptGroups[gi].discLines) drop.add(li);
            return rewriteUrlsOnly(lines.filter((_, li) => !drop.has(li)), baseOrigin, basePath, proxyOrigin);
        });
        return rewriteUrlsOnly(lines, baseOrigin, basePath, proxyOrigin);
    }

    // 第四步：重建 M3U8
    const output = [];

    // 输出全局头部（跳过 TARGETDURATION，后面重新计算）
    let maxSegDur = 0;
    for (const g of keptGroups) {
        for (const line of g.segments) {
            const t = line.trim();
            if (t.startsWith('#EXTINF:')) {
                const m = t.match(/#EXTINF:([\d.]+)/);
                if (m) maxSegDur = Math.max(maxSegDur, Math.ceil(parseFloat(m[1])));
            }
        }
    }

    for (const line of globalHeaders) {
        const trimmed = line.trim();
        if (trimmed.startsWith('#EXT-X-TARGETDURATION')) {
            output.push(`#EXT-X-TARGETDURATION:${maxSegDur || 4}`);
        } else if (trimmed.includes('URI="')) {
            // 🔑 头部的 #EXT-X-KEY / #EXT-X-MAP(AES-128 源常把 KEY 放在第一个 EXTINF 之前):相对 URI 必须解析并走代理,
            //    否则 hls.js 按响应 URL(worker 域)去拼 → 拉到 worker 的帮助页当密钥 → 解密失败(未过滤路径早就这么做,过滤路径漏了)
            output.push(line.replace(/URI="([^"]+)"/g, (match, uri) => {
                const absoluteUrl = resolveUrl(uri, baseOrigin, basePath);
                return `URI="${proxyOrigin}/?url=${encodeURIComponent(absoluteUrl)}"`;
            }));
        } else {
            output.push(line);
        }
    }

    // 输出保留的分段组（TS 分段直连 CDN，不走代理）
    // 组与组之间保留 DISCONTINUITY，告知解码器重置时间戳（防止音画不同步）;skip = 核对过 PTS 连续、可以不标的边界(见第三步 C)
    const headLen = output.length;
    const emit = (skip) => {
        const out = output.slice(0, headLen);
        for (let gi = 0; gi < keptGroups.length; gi++) {
            if (gi > 0 && !skip.has(gi)) {
                out.push('#EXT-X-DISCONTINUITY');
            }
            const g = keptGroups[gi];
            for (const line of g.segments) {
                const trimmed = line.trim();
                if (trimmed === '' || trimmed.startsWith('#')) {
                    if (trimmed.includes('URI="')) {
                        out.push(line.replace(/URI="([^"]+)"/g, (match, uri) => {
                            const absoluteUrl = resolveUrl(uri, baseOrigin, basePath);
                            return `URI="${proxyOrigin}/?url=${encodeURIComponent(absoluteUrl)}"`;
                        }));
                    } else {
                        out.push(line);
                    }
                } else {
                    const absoluteUrl = resolveUrl(trimmed, baseOrigin, basePath);
                    out.push(absoluteUrl);
                }
            }
        }
        out.push('#EXT-X-ENDLIST');
        return out;
    };
    const full = emit(new Set());

    // 🔒 最后一道闸:无论上面怎么判,绝不返回一份 0 分片的清单(那等于给播放器一个"合法的空"——静默死亡)。
    if (!full.some(l => l.trim().startsWith('#EXTINF:'))) {
        console.log(`[AdFilter] SKIP: filtered result has 0 segments (${groups.length} groups) → passing playlist through unfiltered`);
        return rewriteUrlsOnly(lines, baseOrigin, basePath, proxyOrigin);
    }

    mergeUnits((skip) => emit(skip).join('\n'));
    console.log(`[AdFilter] Removed ${adsRemoved} ad groups (${adDuration.toFixed(1)}s), kept ${keptGroups.length} content groups (${groups.length} total)`);

    return full.join('\n');
}

// 去假断点(v2.5 场景切块 / v2.6 接缝):每份清单最多抽几片核对(每片一个子请求,免费版每次调用上限 50 个);
//   核对总时限(超时的单位 = 不去,原样标;这次结果不进缓存,下一个请求再核);核对结果按清单指纹缓存多久
const MERGE_PROBES_MAX = 20;
const MERGE_GROUP_PROBES_MAX = 240;   // 定长切块逐组核:每组 1 片(一集 90-110 组);再长的只核前 240 组
const MERGE_PROBE_MS = 3000;
const MERGE_BG_MS = 25000;            // 后台(ctx.waitUntil)接着核的总时限(响应之后最多还能跑 30 秒)
const MERGE_PARTIAL_SEC = 60;         // 当场没核完、后台还在核时,先存的"部分结论"多久过期(后台核完会覆盖)
const MERGE_RUNS_MAX = 16;            // 一个 isolate 里 hls.js 起的后台核对最多同时几遍(每遍攥着一份清单 + 计划;多了这次先不起,原生播放器不受限)
const PROBE_CACHE_VER = 'p2';
const MERGE_CACHE_SEC = 24 * 3600;
const MERGE_RETRY_SEC = 600;    // 没核完(有片取不到 / 超时)的结论存多久:这段时间里照这次的结论用,不再每个请求都等
const MERGE_CACHE_VER = 'm6';   // 改了出计划 / 核对的规则就换一个,旧缓存(边界下标的含义变了)自动作废(m6:值从 skip 数组改成 {k,d,s})
const TS_HEAD_BYTES = 16384;

/** 一个组(segments 行)真正输出的分片:[{url 绝对地址, dur}] —— EXTINF 之后的第一行非注释行是分片地址 */
function segListOf(segLines, baseOrigin, basePath) {
    const out = [];
    let dur = 0;
    for (const line of segLines) {
        const t = line.trim();
        if (t.startsWith('#EXTINF:')) { dur = parseFloat(t.slice(8)) || 0; continue; }
        if (!t || t.startsWith('#')) continue;
        out.push({ url: resolveUrl(t, baseOrigin, basePath), dur });
        dur = 0;
    }
    return out;
}

/**
 * 当场核对只给"原生播放器自己来拉清单"做:苹果原生 HLS(iPhone / iPad / Mac Safari 的 <video>、AVPlayer、AirPlay)在假断点上
 *   顿声音,值得多等几百毫秒;页面自己的 fetch()(测速 / 嗅探分辨率 / 预拉下一集 / adCut 拉清单)和 hls.js 的 XHR 不该等
 *   (hls.js 来拉的在后台核,见 playerFetch)。
 *   区分靠请求头(2026-12-01 iPad 模拟器实测):原生播放器带 X-Playback-Session-Id、Sec-Fetch-Dest: video;页面 fetch 是
 *   Sec-Fetch-Dest: empty(UA 分不出来:iPad 的 Safari 默认发 Mac 桌面 UA,页面和播放器同一个 UA)。老系统 / AirPlay 接收端
 *   是 AppleCoreMedia/… UA。?merge=1 / ?merge=0 强制开 / 关(测试用;0 连缓存的结论也不用)。
 */
function mergeParam(request) {
    try { return new URL(request.url).searchParams.get('merge'); } catch (e) { return null; }
}
function wantsMerge(request) {
    try {
        const m = mergeParam(request);
        if (m === '1') return true;
        if (m === '0') return false;
        const h = request.headers;
        if (h.get('x-playback-session-id')) return true;
        if (/^(video|audio)$/i.test(h.get('sec-fetch-dest') || '')) return true;
        return /AppleCoreMedia/i.test(h.get('user-agent') || '');
    } catch (e) { return false; }
}
// hls.js 播放器自己拉清单(v2.8):响应不等,核对放后台(核完存结论,下一个来拉的拿干净的)。请求头上分不出 hls.js 的 XHR 和页面
//   自己的 fetch(都是 Sec-Fetch-Dest: empty、Accept: */*,同一个 UA、同一个地址),所以由播放器自己打标记:网页(index.html 的
//   OfflineLoader,只对 manifest / level 清单)和电视版(tv/play.js 的 xhrSetup,只对经 worker 的 ?url= 地址)拉清单时带
//   Accept: application/vnd.apple.mpegurl, */*;q=0.8 —— CORS 安全头,不触发预检;测速 / 嗅探 / 补测 / 分诊 / 离线下载这些
//   页面 fetch 不带,不会每条线路都起一遍核对。没打标记的请求和以前一模一样;标记本身不往上游带(上游看到的仍是 */*)。
function playerFetch(request) {
    try { return /mpegurl/i.test(request.headers.get('accept') || ''); } catch (e) { return false; }
}

// 同一份清单(同一个缓存键)在本 isolate 里同时只核一遍(v2.8):起这一遍的请求 await 自己的 Promise;后来的(原生播放器)
//   轮询 run.result / run.job.snapshot() —— 只读纯数据,不 await 别的请求起的 Promise(Workers 里跨请求等别人的 I/O 结果会被
//   运行时拦 / 告警)。一遍跑过 MERGE_BG_MS + 5s 还没完(起它的请求后台已被掐掉、Promise 永远不落地)→ 当没在跑。
const mergeRuns = new Map();   // key → { job, finish, result, settled, t0 }
function liveMergeRun(key) {
    const run = mergeRuns.get(key);
    if (run && Date.now() - run.t0 < MERGE_BG_MS + 5000) return run;
    if (run) mergeRuns.delete(key);
    return null;
}
function liveMergeRuns() {
    for (const key of [...mergeRuns.keys()]) liveMergeRun(key);
    return mergeRuns.size;
}
// note:后台起的(hls.js)没有响应可以打日志,核完自己打一行(wrangler tail 看得到)
function startMergeRun(key, text, targetURL, origin, plan, out0, bg, note) {
    const ac = new AbortController();
    const killer = setTimeout(() => ac.abort(), bg ? MERGE_BG_MS : MERGE_PROBE_MS);
    const job = startRefine(text, targetURL, origin, plan, out0, makeProber(origin, ac.signal, bg));
    const run = { job, result: null, settled: false, t0: Date.now() };
    run.finish = job.done.then(async r => {
        run.settled = true;
        run.result = r;
        clearTimeout(killer);
        if (note) console.log(`[AdFilter] PTS background ${note}: kept ${r.v.k.length} deleted group(s), dropped ${r.v.d.length} insert(s), merged ${r.v.s.length}/${r.of} DISCONTINUITY, ${r.complete ? 'complete' : 'incomplete'} in ${Date.now() - run.t0}ms (${r.how})`);
        await mergeCachePut(key, r.v, r.complete ? MERGE_CACHE_SEC : MERGE_RETRY_SEC);
        return r;
    }).finally(() => { if (mergeRuns.get(key) === run) mergeRuns.delete(key); });
    mergeRuns.set(key, run);
    if (bg) bg(run.finish.catch(() => { }));   // 马上登记:观众在等的这 3 秒里断开 / hls.js 请求根本不等,后台也要接着核完
    return run;
}
async function pollMergeRun(run, ms) {
    const end = Date.now() + ms;
    while (!run.result && Date.now() < end) await new Promise(rs => setTimeout(rs, Math.max(1, Math.min(50, end - Date.now()))));
    return run.result;
}

/** 32 位 FNV-1a(缓存键用:同一份上游清单 → 同一个键) */
function fnv32(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36);
}

// 核对结果的缓存:两层 —— 本 isolate 内存(同一台边缘机器上的重复请求)+ Cache API(同一机房;只在自定义域名上生效,
//   workers.dev 上 put 是空操作,失败一律当没缓存)。存的是结论,不是整份清单:{ k: 核对后救回的组, d: 核对后删掉的组
//   (都是原清单组下标), s: 那个版本里去掉哪些边界(它的 keptGroups 下标)}。
//   键里有上游清单全文的指纹,内容一变就换键;规则一改就换 MERGE_CACHE_VER。
//   指纹只算清单结构:分片地址的查询串去掉(纯净这类分片带每次都变的 ?sign=,带着算就永远命中不了)。
//   没核完的结论(有片取不到 / 超时)也存,只存 MERGE_RETRY_SEC:CDN 封了 CF 出口时不至于每个请求都白等 3 秒,过一阵再核。
const mergeMem = new Map();   // key → { v: {k, d, s}, exp: 过期时刻 ms }
//   键用 SHA-256(代理是公开的:32 位哈希能被人凑出碰撞,拿自己的清单把别人那集的结论换掉)
async function mergeCacheKey(origin, targetURL, text) {
    const shape = text.split('\n').map(l => { const t = l.trim(); return t && t[0] !== '#' ? t.split('?')[0] : t; }).join('\n');
    return `${origin}/__merge/${MERGE_CACHE_VER}/${await sha256hex(targetURL.origin + targetURL.pathname + '\n' + shape)}`;
}
async function sha256hex(str) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
    return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function mergeCacheGet(key) {
    const m = mergeMem.get(key);
    if (m && m.exp > Date.now()) return m.v;
    if (m) mergeMem.delete(key);
    try {
        if (typeof caches === 'undefined' || !caches.default) return null;
        const r = await caches.default.match(new Request(key));
        if (!r) return null;
        const v = await r.json();
        if (!v || !Array.isArray(v.k) || !Array.isArray(v.d) || !Array.isArray(v.s)) return null;
        mergeMem.set(key, { v, exp: Date.now() + 60e3 });   // Cache API 自己管过期;内存里只放一分钟,省得超过它的 max-age
        return v;
    } catch (e) { return null; }
}
async function mergeCachePut(key, v, ttlSec = MERGE_CACHE_SEC, memOnly = false) {
    mergeMem.set(key, { v, exp: Date.now() + ttlSec * 1000 });
    if (mergeMem.size > 500) mergeMem.delete(mergeMem.keys().next().value);
    if (memOnly) return;
    try {
        if (typeof caches === 'undefined' || !caches.default) return;
        await caches.default.put(new Request(key), new Response(JSON.stringify(v), {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttlSec}` },
        }));
    } catch (e) { }
}

/**
 * 按计划核对并给出可以去掉的边界(keptGroups 下标)。每片只取一次(单位之间可能共用探片);
 *   complete = 每片都取到了(核不上的是真断点,结果可以缓存;有片取不到 / 超时 → 不缓存,下个请求再核)。
 */
function startMergePlan(pm, head) {
    const memo = new Map();
    const get = url => { if (!memo.has(url)) memo.set(url, head(url)); return memo.get(url); };
    const res = new Array(pm.units.length).fill(null);
    const sum = (final) => {
        const skip = new Set();
        pm.units.forEach((u, k) => { if (res[k] && res[k].ok) for (const gi of u.gis) skip.add(gi); });
        return { skip, res: res.map(r => r || { ok: false, why: 'pending', final: false }), complete: final && res.every(r => r && r.final !== false) };
    };
    const done = Promise.all(pm.units.map((u, k) => verifySceneMerge(u.probes, get)
        .catch(e => ({ ok: false, why: e.name || 'error', final: false }))
        .then(r => { res[k] = r; })))
        .then(() => sum(true));
    return { done, snapshot: () => sum(false) };
}
async function runMergePlan(pm, head) { return startMergePlan(pm, head).done; }

/**
 * 缓存里的结论 {k, d, s} 套到这份清单上:k / d 有东西就带着它们重跑 rewriteM3u8 出那个版本(rewriteM3u8 只认当前仍是 rescue / hidden
 *   的组,旧的 / 乱填的下标不管),再按 s 去掉那个版本里的标记(下标越界的不管)。plan0 / out0 = 第一遍(今天的规则)的计划和输出。
 */
function applyRefine(text, targetURL, origin, plan0, out0, v) {
    const ints = a => (Array.isArray(a) ? a.filter(x => Number.isInteger(x) && x >= 0) : []);
    const k = ints(v.k), d = ints(v.d);
    let plan = plan0, out = out0;
    if (k.length || d.length) {
        plan = {};
        out = rewriteM3u8(text, targetURL, origin, plan, { keep: new Set(k), drop: new Set(d) });
    }
    const s = ints(v.s).filter(gi => gi > 0 && gi <= (plan.of || 0));
    if (s.length && plan.build) out = plan.build(new Set(s));
    return { out, of: plan.of || 0, v: { k, d, s } };
}

/**
 * 核一遍(没有缓存时:原生播放器来拉当场核 / hls.js 来拉在后台核,都经 startMergeRun):① 有 plan.verify 先定组(runVerifyPlan),带着结论(连同沿正片时钟核过的接缝 cont)重跑出那个版本;
 *   ② 那个版本有 plan.merge 就去假断点(核过的接缝直接算核上,其余照 startMergePlan)。两步共用 head(探片器)。
 *   返回 { done: Promise<结果>, snapshot(): 结果 } —— 结果 = { out, of, v: {k, d, s}, complete, how };done 不会 reject(出错 = 照今天的规则)。
 *   snapshot:①还没核完 → 今天的版本(不去标记);①核完了 → 那个版本 + ②已经核上的。
 */
function startRefine(text, targetURL, origin, plan0, out0, head) {
    const st = { plan: plan0, out: out0, k: [], d: [], vDone: !plan0.verify, vComplete: true, vWhy: '', mjob: null };
    const result = (mr, final) => {
        const pm = st.plan.merge;
        const skip = new Set([...((pm && pm.pre) || []), ...(mr ? mr.skip : [])]);
        const out = skip.size && st.plan.build ? st.plan.build(skip) : st.out;
        const mWhy = pm ? `merge ${pm.pre ? pm.pre.size : 0} proven + ${pm.probes} probes${mr ? ': ' + mergeSummary(pm, mr.res) : ''}` : 'no merge plan';
        return {
            out, of: st.plan.of || 0, v: { k: st.k, d: st.d, s: [...skip] },
            complete: final && st.vComplete && (!mr || mr.complete),
            how: (plan0.verify ? `verify ${plan0.verify.probes} probes: ${st.vWhy}; ` : '') + mWhy,
        };
    };
    const done = (async () => {
        if (plan0.verify) {
            const v = await runVerifyPlan(plan0.verify, head);
            st.k = [...v.keep].sort((a, b) => a - b);
            st.d = [...v.drop].sort((a, b) => a - b);
            st.vComplete = v.complete;
            st.vWhy = v.res.map(x => x.why).join(' | ');
            if (st.k.length || st.d.length || v.cont.size) {
                const p = {};
                st.out = rewriteM3u8(text, targetURL, origin, p, { keep: v.keep, drop: v.drop, cont: v.cont });
                st.plan = p;
            }
            st.vDone = true;
        }
        const pm = st.plan.merge;
        if (!pm) return result(null, true);
        st.mjob = startMergePlan(pm, head);
        return result(await st.mjob.done, true);
    })().catch(e => ({ out: out0, of: plan0.of || 0, v: { k: [], d: [], s: [] }, complete: false, how: 'error ' + (e && e.name) }));
    const snapshot = () => {
        if (!st.vDone) return { out: out0, of: plan0.of || 0, v: { k: [], d: [], s: [] }, complete: false, how: 'verify pending' };
        return result(st.mjob ? st.mjob.snapshot() : null, false);
    };
    return { done, snapshot };
}

/** 日志用:单位少(场景切块 / 接缝)逐个列;定长切块上百个只给计数 + 前几个核不上的原因 */
function mergeSummary(pm, res) {
    if (pm.units.length <= 12) return res.map((x, k) => `${pm.units[k].scene ? 'run' : 'seam'} ${pm.units[k].gis.length} ${x.why}`).join('; ');
    const ok = res.filter(x => x.ok).length, bad = res.filter(x => !x.ok);
    return `${ok}/${res.length} boundaries continuous` + (bad.length ? '; ' + bad.slice(0, 4).map(x => x.why).join('; ') : '');
}

// 探片:每片首帧 PTS 按地址(去掉查询串:纯净这类签名每次都变)缓存 —— 一片的 PTS 永远不变,没核完的下一次接着核、不重新取。
//   三层:本次调用内同一地址只取一次 / 本 isolate 内存 / Cache API(同机房)。取不到 / 认不出的不缓存。
//   makeProber(origin, signal, bg) → url => Promise<{v, a}|null>;bg = ctx.waitUntil(放后台写缓存,不拖响应)。
const probeMem = new Map();   // 地址 → { r: {v, a}, exp }
function makeProber(origin, signal, bg) {
    const memo = new Map();
    return (url) => {
        const k = String(url).split('?')[0];
        if (memo.has(k)) return memo.get(k);
        const pr = (async () => {
            const m = probeMem.get(k);
            if (m && m.exp > Date.now()) return m.r;
            const ck = `${origin}/__probe/${PROBE_CACHE_VER}/${fnv32(k)}-${k.length}`;
            const keep = (r) => { probeMem.set(k, { r, exp: Date.now() + MERGE_CACHE_SEC * 1000 }); if (probeMem.size > 20000) probeMem.delete(probeMem.keys().next().value); };
            try {
                if (typeof caches !== 'undefined' && caches.default) {
                    const hit = await caches.default.match(new Request(ck));
                    // 值里带完整地址,读出来对一下:哈希撞上的(或者别人故意凑的)当没命中
                    if (hit) { const r = await hit.json(); if (r && r.k === k && typeof r.v === 'number') { const rr = { v: r.v, a: r.a }; keep(rr); return rr; } }
                }
            } catch (e) { }
            const h = await fetchTsHead(url, signal).catch(() => null);
            const r = h ? tsFirstPts(h) : null;
            if (r) {
                keep(r);
                const put = (async () => {
                    try {
                        if (typeof caches !== 'undefined' && caches.default) await caches.default.put(new Request(ck), new Response(JSON.stringify({ k, v: r.v, a: r.a }), {
                            headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${MERGE_CACHE_SEC}` },
                        }));
                    } catch (e) { }
                })();
                if (bg) bg(put); else await put;
            }
            return r;
        })();
        memo.set(k, pr);
        return pr;
    };
}

/**
 * TS 分片开头里第一个视频 / 音频 PES 的 PTS(90kHz,33 位)。PAT → PMT → 流 PID → PES 头。
 * 认不出(不是 TS、16KB 里没有视频 PES)返回 null;没有音频轨时 a = -1。
 */
function tsFirstPts(u8) {
    let s = 0;
    while (s + 188 < u8.length && !(u8[s] === 0x47 && u8[s + 188] === 0x47)) s++;
    let pmt = -1, vpid = -1, apid = -1, v = -1, a = -1;
    const pts = (q) => ((u8[q] >> 1) & 7) * 1073741824 + ((u8[q + 1] << 7) | (u8[q + 2] >> 1)) * 32768 + ((u8[q + 3] << 7) | (u8[q + 4] >> 1));
    for (let i = s; i + 188 <= u8.length; i += 188) {
        if (u8[i] !== 0x47) break;
        const pusi = (u8[i + 1] & 0x40) !== 0, pid = ((u8[i + 1] & 0x1f) << 8) | u8[i + 2], afc = (u8[i + 3] >> 4) & 3, end = i + 188;
        if (afc === 0 || afc === 2) continue;
        let p = i + 4;
        if (afc === 3) p += 1 + u8[i + 4];
        if (p >= end) continue;
        if (pid === 0 && pusi && pmt < 0) {
            p += 1 + u8[p];
            const secEnd = Math.min(end, p + 3 + (((u8[p + 1] & 0x0f) << 8) | u8[p + 2]) - 4);
            for (let q = p + 8; q + 4 <= secEnd; q += 4) {
                if (((u8[q] << 8) | u8[q + 1]) !== 0) { pmt = ((u8[q + 2] & 0x1f) << 8) | u8[q + 3]; break; }
            }
        } else if (pid === pmt && pusi && vpid < 0) {
            p += 1 + u8[p];
            const secEnd = Math.min(end, p + 3 + (((u8[p + 1] & 0x0f) << 8) | u8[p + 2]) - 4);
            for (let q = p + 12 + (((u8[p + 10] & 0x0f) << 8) | u8[p + 11]); q + 5 <= secEnd; q += 5 + (((u8[q + 3] & 0x0f) << 8) | u8[q + 4])) {
                const st = u8[q], ep = ((u8[q + 1] & 0x1f) << 8) | u8[q + 2];
                if (vpid < 0 && (st === 0x1b || st === 0x24 || st === 0x02 || st === 0x01 || st === 0x10)) vpid = ep;
                else if (apid < 0 && (st === 0x0f || st === 0x11 || st === 0x03 || st === 0x04 || st === 0x81)) apid = ep;
            }
        } else if (pusi && (pid === vpid || pid === apid) && p + 14 <= end &&
            u8[p] === 0 && u8[p + 1] === 0 && u8[p + 2] === 1 && (u8[p + 7] & 0x80)) {
            if (pid === vpid && v < 0) v = pts(p + 9);
            if (pid === apid && a < 0) a = pts(p + 9);
            if (v >= 0 && (a >= 0 || apid < 0)) break;
        }
    }
    return v >= 0 ? { v, a } : null;
}

/**
 * 核对一个去标记单位抽的几片(场景切块一串的首尾 / 接缝两边):相对第一片,每片首帧 PTS 之差 ≈ 输出时间轴上的位置之差(at,
 *   视频必须、有音频也要)。容差 0.3s + 0.15% 跨度(EXTINF 写 2.000、实际 2.002 这类累计漂移);真断点差的是整片长(PTS 重启)
 *   或一段插播长(时钟架桥),远超容差。任何一片取不到 / 认不出 → false(不去标记,原样输出),final:false = 这次的结论不能缓存。
 *   head(url) → Promise<Uint8Array|null>。
 */
async function verifySceneMerge(probes, head) {
    const W = 8589934592;   // 2^33
    const heads = await Promise.all(probes.map(p => head(p.url).catch(() => null)));
    const t = heads.map(h => (h && typeof h.v === 'number' ? h : (h ? tsFirstPts(h) : null)));   // 探片缓存给的是解析好的 {v, a}
    if (t.some(x => !x)) return { ok: false, why: 'probe failed', final: false };
    const d = (x, y) => { let r = (x - y) % W; if (r < 0) r += W; if (r > W / 2) r -= W; return r / 90000; };
    for (let k = 1; k < probes.length; k++) {
        const want = probes[k].at - probes[0].at, tol = 0.3 + 0.0015 * Math.abs(want);
        const dv = d(t[k].v, t[0].v);
        if (Math.abs(dv - want) > tol) return { ok: false, why: `video pts ${dv.toFixed(3)}s vs list ${want.toFixed(3)}s` };
        if (t[k].a >= 0 && t[0].a >= 0) {
            const da = d(t[k].a, t[0].a);
            if (Math.abs(da - want) > tol) return { ok: false, why: `audio pts ${da.toFixed(3)}s vs list ${want.toFixed(3)}s` };
        }
    }
    return { ok: true, why: `${probes.length} probes match` };
}

/** 取 TS 分片前 TS_HEAD_BYTES 字节(Range;CDN 不认 Range 回 200 也只读这么多就断开) */
async function fetchTsHead(url, signal) {
    const u = new URL(url);
    const r = await fetch(url, {
        signal,
        headers: {
            'Range': `bytes=0-${TS_HEAD_BYTES - 1}`,
            'Referer': u.origin + '/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
    });
    if (!r.ok || !r.body) { try { if (r.body) r.body.cancel().catch(() => { }); } catch (e) { } return null; }   // 403/404 也要放掉连接(每次调用最多同时开 6 个)
    const reader = r.body.getReader();
    const buf = new Uint8Array(TS_HEAD_BYTES);
    let n = 0;
    while (n < TS_HEAD_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        const take = Math.min(value.length, TS_HEAD_BYTES - n);
        buf.set(value.subarray(0, take), n);
        n += take;
    }
    reader.cancel().catch(() => { });
    return buf.subarray(0, n);
}

/**
 * 无过滤模式（?nofilter=1）：不做任何广告判定，只做 URL 重写。
 *   - 主清单:子清单 URL → 代理(保留 nofilter=1,整条链都不过滤)
 *   - 子清单:分段 → 绝对 URL 直连 CDN;URI="…"(密钥/初始化段) → 代理
 */
function rewriteNoFilter(content, baseUrl, proxyPrefix) {
    const baseOrigin = baseUrl.origin;
    const basePath = baseUrl.pathname.substring(0, baseUrl.pathname.lastIndexOf('/') + 1);
    const lines = content.split('\n');
    const isMaster = lines.some(l => l.trim().startsWith('#EXT-X-STREAM-INF'));
    const output = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            if (trimmed.includes('URI="')) {
                output.push(lines[i].replace(/URI="([^"]+)"/g, (m, uri) => `URI="${proxyPrefix}${encodeURIComponent(resolveUrl(uri, baseOrigin, basePath))}"`));
            } else {
                output.push(lines[i]);
            }
        } else {
            const absoluteUrl = resolveUrl(trimmed, baseOrigin, basePath);
            output.push(isMaster ? proxyPrefix + encodeURIComponent(absoluteUrl) : absoluteUrl);
        }
    }
    return output.join('\n');
}

/**
 * 主播放列表（含 #EXT-X-STREAM-INF）→ 只做 URL 重写
 */
function rewriteMasterPlaylist(lines, baseOrigin, basePath, proxyOrigin) {
    const output = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === '' || trimmed.startsWith('#')) {
            // #EXT-X-MEDIA / #EXT-X-SESSION-KEY 等带 URI="…" 的标签同样要走代理
            if (trimmed.includes('URI="')) {
                output.push(lines[i].replace(/URI="([^"]+)"/g, (match, uri) => `URI="${proxyOrigin}/?url=${encodeURIComponent(resolveUrl(uri, baseOrigin, basePath))}"`));
            } else {
                output.push(lines[i]);
            }
        } else {
            // 子播放列表 URL → 代理重写
            const absoluteUrl = resolveUrl(trimmed, baseOrigin, basePath);
            output.push(`${proxyOrigin}/?url=${encodeURIComponent(absoluteUrl)}`);
        }
    }
    return output.join('\n');
}

/**
 * 纯 URL 重写（无 DISCONTINUITY 广告过滤，但仍清理嵌入式追踪分段）
 */
function rewriteUrlsOnly(lines, baseOrigin, basePath, proxyOrigin) {
    const output = [];
    let skippedCount = 0;
    // 清单主 host(按分段数):广告域名后缀规则只打"外来"分段,见 isOffHostAdDomain
    const hostCount = {};
    for (let i = 0; i + 1 < lines.length; i++) {
        if (!lines[i].trim().startsWith('#EXTINF:')) continue;
        const u = lines[i + 1].trim();
        if (!u || u.startsWith('#')) continue;
        const h = segLocation(resolveUrl(u, baseOrigin, basePath)).host;
        hostCount[h] = (hostCount[h] || 0) + 1;
    }
    const mainHost = topKey(hostCount);
    // 先统一算一遍要删哪些(带"删太多就不删"闸门,见 inlineDropPlan),再逐行输出
    const inlineSegs = [];
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed.startsWith('#EXTINF:')) continue;
        const durMatch = trimmed.match(/#EXTINF:([\d.]+)/);
        inlineSegs.push({ dur: durMatch ? parseFloat(durMatch[1]) : 0, url: (i + 1 < lines.length) ? lines[i + 1].trim() : '' });
    }
    const inlineDrop = inlineDropPlan(inlineSegs, mainHost);
    let inlineIdx = 0;
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();

        // 检查嵌入式广告/追踪分段
        if (trimmed.startsWith('#EXTINF:')) {
            if (inlineDrop[inlineIdx++]) {
                skippedCount++;
                i++; // 跳过 URL 行
                continue;
            }
        }

        if (trimmed === '' || trimmed.startsWith('#')) {
            if (trimmed.includes('URI="')) {
                output.push(lines[i].replace(/URI="([^"]+)"/g, (match, uri) => {
                    const absoluteUrl = resolveUrl(uri, baseOrigin, basePath);
                    return `URI="${proxyOrigin}/?url=${encodeURIComponent(absoluteUrl)}"`;
                }));
            } else {
                output.push(lines[i]);
            }
        } else {
            // TS/媒体分段 → 直连 CDN
            const absoluteUrl = resolveUrl(trimmed, baseOrigin, basePath);
            output.push(absoluteUrl);
        }
    }
    if (skippedCount > 0) {
        console.log(`[AdFilter] rewriteUrlsOnly: removed ${skippedCount} inline tracker(s)`);
    }
    return output.join('\n');
}

/**
 * 分段位置:{ host(小写、去端口), dir: host+目录(到最后一个 / 为止) }。解析不了的返回空串。
 */
function segLocation(absUrl) {
    const m = /^https?:\/\/([^\/?#]+)([^?#]*)/i.exec(absUrl || '');
    if (!m) return { host: '', dir: '' };
    const host = m[1].toLowerCase().replace(/:\d+$/, '');
    const p = m[2] || '/';
    return { host, dir: host + p.substring(0, p.lastIndexOf('/') + 1) };
}

/** 计数表里出现次数最多的键(并列取先出现的);空表返回 '' */
function topKey(counts) {
    let best = '', bestN = -1;
    for (const k in counts) {
        if (counts[k] > bestN) { best = k; bestN = counts[k]; }
    }
    return best;
}

/**
 * 广告域名后缀(.vip/.bet/.casino/.click/.top/.xyz/.buzz)判定 —— 只对【不在清单主 host 上】的绝对 URL 分段生效。
 * 🚨 v2.4 事故:旧规则见 .vip/ 就删,而无尽系(adfg8.vip,含无尽/无尽cc/樱花/lovedan wj 线)、wsyzy(wsyzyts.vip)、
 *    稀饭/月之祠 HLS(dl.playxf.top)整集正片就放在这类 CDN 上 → 0 分片清单(靠前端 nofilter 兜底延迟救回);
 *    樱花更惨:正片全删、只剩开头 6 秒外站成人贴片(ts1.yhzybf.com)→ 不是 0 片、兜底不触发,用户看完 6 秒广告就"播完了"。
 *    插在正片里的赌博追踪片才是这条规则的目标,它们必然来自别的 host。
 */
function isOffHostAdDomain(url, mainHost) {
    if (!/^https?:\/\//i.test(url)) return false;
    const host = segLocation(url).host;
    if (!host || host === mainHost) return false;
    if (!/\.(vip|bet|casino|click|top|xyz|buzz)$/i.test(host)) return false;
    // 比注册域而不是完整 host:adfg8.vip 每集轮换子域(樱花 e1 v5 / e2 v7 / e3 v4,无尽 v10),同一集的正片分散在
    //    v5.adfg8.vip + v7.adfg8.vip 上时,按完整 host 比会把"非最多那个子域"的正片片段静默删掉(集里一段段跳着播,
    //    又不是 0 片、前端兜底不触发)。这些广告后缀都是单级 TLD,取最后两段就是注册域。
    return regDomain(host) !== regDomain(mainHost || '');
}

/** 注册域(粗略版:最后两段;IP 原样返回)—— 只给 isOffHostAdDomain 用,广告后缀都是单级 TLD,够用 */
function regDomain(host) {
    if (!host || /^[\d.]+$/.test(host) || host.indexOf(':') >= 0) return host || '';
    const p = host.split('.');
    return p.length <= 2 ? host : p.slice(-2).join('.');
}

/**
 * 组内单片删除计划(过滤路径的第三步 B 与 rewriteUrlsOnly 共用)。segs:[{dur, url}] 按清单顺序;返回同长度的 bool 数组。
 *   ① 追踪像素:<0.5s、绝对 URL、不是 .ts → 删
 *   ② 外来广告域名分段(isOffHostAdDomain)→ 删;但这类删除若超过分段数或时长的 20%,说明"外来域名"其实是正片
 *      (正片分散在两个注册域的 .vip/.top CDN 上等)→ 一个都不删,只删追踪像素。这些单片删除发生在 20% 保险丝之后、
 *      也不会造成 0 片,别的闸门都兜不住 —— 用户只会看到一集"跳着播"。
 */
function inlineDropPlan(segs, mainHost) {
    let total = 0, adN = 0, adDur = 0;
    const kind = segs.map(s => {
        total += s.dur;
        if (s.dur < 0.5 && /^https?:\/\//i.test(s.url) && !/\.ts(\?|$)/i.test(s.url)) return 1;
        if (isOffHostAdDomain(s.url, mainHost)) { adN++; adDur += s.dur; return 2; }
        return 0;
    });
    const tooMany = adN > 0 && (adN > segs.length * 0.2 || (total > 0 && adDur > total * 0.2));
    if (tooMany) {
        console.log(`[AdFilter] inline ad-domain removals would drop ${adN}/${segs.length} segs (${adDur.toFixed(0)}s / ${total.toFixed(0)}s) → treated as content, kept`);
    }
    return kind.map(k => k === 1 || (k === 2 && !tooMany));
}

// 拿不准的组按 PTS 定(v2.7,第三步 A'):hidden 插播最长多少秒才考虑删(普查见过的 29-38s,留足余量);核对计划最多抽几片
//   (每片一个子请求;和去假断点的 MERGE_PROBES_MAX 分开算,两段加上拉清单本身仍在免费版每次调用 50 个以内;
//   普查 29 集 qwe 系整段接成一段走要 9-22 片)
const HIDDEN_AD_MAX_SEC = 120;
const VERIFY_PROBES_MAX = 24;
const VERIFY_CHAIN_GAP_SEC = 120;   // 两段拿不准的组之间隔着的确定正片不超过这么长 → 接成一段走(省探片)

/**
 * 沿正片时钟核一段拿不准的组(run,见 rewriteM3u8 第三步 A' 的计划):从前面那段正片的末片(Q)出发,期望下一段正片的首帧 PTS =
 *   Q 末片首帧 + Q 末片起点到组尾的时长 + 已认定是正片的组的时长。逐组看首片:
 *   - 对得上 → 这组是正片(rescue 组改为保留;hidden 组照留),期望往后推它的时长;这条接缝也就核过了(cont)
 *   - 对不上 → 这组不在正片时钟上(插播自带时间轴,PTS 从 ~1.4s 重启):rescue 组照删;hidden 组先记下
 *   - 规则删掉、节奏也不像正片的组(skip)不抽,当插播跳过;两段之间隔着的一小截确定正片(anchor)不抽,照它的时长往后推
 *   记下的 hidden 组要等到后面再有一片对上(拿不准的组或 R)才删 —— 那说明正片时钟跳过了它、两边正片互相接得上;
 *   一直没对上(时钟架桥 / 中间有组判错 / 段在片尾)→ hidden 一个不删,已经核上的 rescue 照留(它们各自和前面的正片接上了)。
 *   cont 只记"前一组也是抽片核过的"接缝(隔着没抽的 anchor 就不记,那几条接缝留给去假断点自己核)。
 *   容差同 verifySceneMerge:0.3s + 0.15% 跨度,视频必须、有音频也要。有片取不到 → 到那里为止(之前的结论照用),final:false。
 *   返回 { keep:[oi], drop:[oi], cont:[[oi, 前一组正片的 oi]], final, why }。
 */
async function verifyRun(run, head) {
    const W = 8589934592;   // 2^33
    const urls = [run.q.url, ...run.items.filter(it => it.url && it.kind !== 'skip' && it.kind !== 'anchor').map(it => it.url), ...(run.r ? [run.r.url] : [])];
    const heads = await Promise.all(urls.map(u => Promise.resolve().then(() => head(u)).catch(() => null)));
    const pts = new Map();
    // head 给的可能是原始字节,也可能是探片器解析好的 {v, a}
    urls.forEach((u, k) => { const h = heads[k]; if (!pts.get(u)) pts.set(u, h && typeof h.v === 'number' ? h : (h ? tsFirstPts(h) : null)); });
    const out = { keep: [], drop: [], cont: [], final: true, why: '' };
    const q = pts.get(run.q.url);
    if (!q) return { ...out, final: false, why: 'probe failed' };
    const d = (x, y) => { let r = (x - y) % W; if (r < 0) r += W; if (r > W / 2) r -= W; return r / 90000; };
    const onClock = (p, want) => {
        const tol = 0.3 + 0.0015 * Math.abs(want);
        if (Math.abs(d(p.v, q.v) - want) > tol) return false;
        return !(p.a >= 0 && q.a >= 0 && Math.abs(d(p.a, q.a) - want) > tol);
    };
    let off = run.q.tail, prev = run.q.oi, pending = [];
    const steps = run.items.concat(run.r ? [{ ...run.r, kind: 'close', dur: 0 }] : []);
    for (const it of steps) {
        if (it.kind === 'skip') continue;
        if (it.kind === 'anchor') { off += it.dur; prev = -1; continue; }
        const p = pts.get(it.url);
        if (!p) return { ...out, final: false, why: `probe failed at group ${it.oi}` };
        if (onClock(p, off + it.lead)) {
            if (it.kind === 'rescue') out.keep.push(it.oi);
            if (prev >= 0) out.cont.push([it.oi, prev]);
            out.drop.push(...pending);
            pending = [];
            prev = it.oi;
            off += it.dur;
        } else if (it.kind === 'hidden') {
            pending.push(it.oi);
        } else if (it.kind === 'close') {
            return { ...out, why: `keep ${out.keep.length} drop ${out.drop.length}, closing group off clock by ${(d(p.v, q.v) - off - it.lead).toFixed(3)}s` };
        }
    }
    return { ...out, why: `keep ${out.keep.length} drop ${out.drop.length}` };
}

/** 按 plan.verify 核所有段(每片只取一次);complete = 每段都核完了(结论可以长缓存) */
async function runVerifyPlan(pv, head) {
    const memo = new Map();
    const get = url => { if (!memo.has(url)) memo.set(url, Promise.resolve().then(() => head(url))); return memo.get(url); };
    const res = await Promise.all(pv.runs.map(run => verifyRun(run, get).catch(e => ({ keep: [], drop: [], cont: [], final: false, why: e.name || 'error' }))));
    const keep = new Set(), drop = new Set(), cont = new Map();
    for (const r of res) {
        r.keep.forEach(oi => keep.add(oi));
        r.drop.forEach(oi => drop.add(oi));
        r.cont.forEach(([oi, p]) => cont.set(oi, p));
    }
    return { keep, drop, cont, res, complete: res.every(r => r.final !== false) };
}

/**
 * 解析相对 URL 为绝对 URL
 */
function resolveUrl(url, baseOrigin, basePath) {
    if (url.startsWith('http://') || url.startsWith('https://')) {
        return url; // 已经是绝对 URL
    }
    if (url.startsWith('//')) {
        return 'https:' + url; // 协议相对 URL
    }
    if (url.startsWith('/')) {
        return baseOrigin + url; // 根相对 URL
    }
    return baseOrigin + basePath + url; // 路径相对 URL
}

function errorResponse(error, status = 400) {
    return new Response(JSON.stringify({ error }), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS }
    });
}

function getHelpPage(origin) {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <title>CORS API 代理</title>
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; 
               max-width: 700px; margin: 50px auto; padding: 20px; line-height: 1.6; 
               background: #1a1a2e; color: #eee; }
        h1 { color: #e50914; }
        code { background: #16213e; padding: 3px 8px; border-radius: 4px; }
        pre { background: #16213e; padding: 15px; border-radius: 8px; overflow-x: auto; }
        .example { background: #0f3460; padding: 15px; border-left: 4px solid #e50914; margin: 20px 0; border-radius: 4px; }
    </style>
</head>
<body>
    <h1>🌐 CORS API 代理</h1>
    <p>用于中转无法直接访问的视频资源站 API 和视频流</p>
    
    <h2>使用方法</h2>
    <div class="example">
        <code>${origin}/?url=目标URL</code>
    </div>
    
    <h2>示例</h2>
    <pre>${origin}/?url=https://example.com/video.m3u8</pre>
    
    <h2>支持的功能</h2>
    <ul>
        <li>✅ 代理 HLS (m3u8) 视频流</li>
        <li>✅ 代理资源站 API 请求</li>
        <li>✅ 支持 Range 请求（视频快进/快退）</li>
        <li>✅ 完整的 CORS 头支持</li>
        <li>✅ 超时保护（15秒）</li>
    </ul>
    
    <p style="margin-top: 40px; color: #888; font-size: 12px;">
        配合 dongguaTV 使用：在 .env 中设置 CORS_PROXY_URL=${origin}
    </p>
</body>
</html>`;
}
