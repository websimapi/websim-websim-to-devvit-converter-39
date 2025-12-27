// WebSim API Integration
// Re-using the logic provided in the prompt, structured as an ES Module

const API_BASE = '/api/v1';

async function makeRequest(endpoint, options = {}) {
    const response = await fetch(`${API_BASE}${endpoint}`, {
        ...options,
        headers: {
            'Content-Type': 'application/json',
            ...options.headers
        }
    });
    
    if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`API Error ${response.status}: ${errorText}`);
    }
    
    return response.json();
}

async function fetchRaw(endpoint) {
    const response = await fetch(`${API_BASE}${endpoint}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.arrayBuffer();
}

export function getProjectById(projectId) {
    return makeRequest(`/projects/${projectId}`);
}

export function getProjectBySlug(username, slug) {
    return makeRequest(`/users/${username}/slugs/${slug}`);
}

export function getProjectRevisions(projectId, params = {}) {
    const query = new URLSearchParams(params).toString();
    return makeRequest(`/projects/${projectId}/revisions?${query}`);
}

export async function getAllProjectRevisions(projectId) {
    let allRevisions = [];
    let hasNextPage = true;
    let afterCursor = null;

    // Safety limit to prevent infinite loops on massive histories
    let pageCount = 0;
    const MAX_PAGES = 10;

    while (hasNextPage && pageCount < MAX_PAGES) {
        const params = { first: 50 };
        if (afterCursor) {
            params.after = afterCursor;
        }

        try {
            const response = await getProjectRevisions(projectId, params);
            if (response.revisions && response.revisions.data) {
                allRevisions = allRevisions.concat(response.revisions.data);
            }
            
            hasNextPage = response.revisions?.meta?.has_next_page || false;
            afterCursor = response.revisions?.meta?.end_cursor;
            
            if (!afterCursor) hasNextPage = false;
        } catch (e) {
            console.warn("Error fetching revision page", e);
            hasNextPage = false;
        }
        pageCount++;
    }

    return allRevisions;
}

export async function getAllAssets(projectId, version) {
    let allAssets = [];
    let hasNextPage = true;
    let afterCursor = null;
    let pageCount = 0;
    
    // Fetch up to 1000 assets (20 pages * 50) to prevent timeouts
    const MAX_PAGES = 20;

    console.log(`[API] Starting asset fetch for ${projectId} v${version}...`);

    while (hasNextPage && pageCount < MAX_PAGES) {
        const params = new URLSearchParams();
        params.set('first', '50');
        if (afterCursor) params.set('after', afterCursor);
        
        try {
            const res = await makeRequest(`/projects/${projectId}/revisions/${version}/assets?${params.toString()}`);
            
            let pageData = [];
            let meta = null;

            // Handle various API response shapes
            if (res.assets && res.assets.data) {
                // { assets: { data: [...], meta: ... } }
                pageData = res.assets.data;
                meta = res.assets.meta;
            } else if (res.data && Array.isArray(res.data)) {
                // { data: [...], meta: ... }
                pageData = res.data;
                meta = res.meta;
            } else if (Array.isArray(res)) {
                // [...]
                pageData = res;
                meta = null;
            } else if (res.assets && Array.isArray(res.assets)) {
                // { assets: [...] }
                pageData = res.assets;
                meta = null;
            }

            if (pageData.length > 0) {
                allAssets = allAssets.concat(pageData);
            }

            if (meta && meta.has_next_page && meta.end_cursor) {
                hasNextPage = true;
                afterCursor = meta.end_cursor;
            } else {
                hasNextPage = false;
            }
        } catch (e) {
            console.warn(`[API] Asset page ${pageCount} fetch failed:`, e);
            hasNextPage = false;
        }
        pageCount++;
    }
    
    console.log(`[API] Fetched ${allAssets.length} assets total.`);
    return allAssets;
}

// Backwards compatibility alias
export const getAssets = getAllAssets;

export async function getAssetContent(projectId, version, path) {
    const ab = await fetchRaw(`/projects/${projectId}/revisions/${version}/assets/${encodeURIComponent(path)}/content`);
    try {
        // Only check for JSON wrapper if it's small enough to be metadata
        // Large binary files (audio/images) shouldn't be decoded as text for performance
        if (ab.byteLength < 500000) { 
            const text = new TextDecoder().decode(ab);
            if (text.trim().startsWith('{')) {
                const json = JSON.parse(text);
                const content = json.content || json.data;
                if (content && typeof content === 'string') {
                    return new TextEncoder().encode(content).buffer;
                }
            }
        }
    } catch(e) {}
    return ab;
}

export async function getProjectHtml(projectId, version) {
    // 1. Priority: Fetch Revision Data (Metadata + potential content)
    // This is more reliable as the dedicated /html endpoint often returns 403
    try {
        console.log(`[API] Fetching revision metadata for HTML...`);
        const response = await fetch(`${API_BASE}/projects/${projectId}/revisions/${version}`);
        if (response.ok) {
            const data = await response.json();
            const rev = data.revision || data; // Handle nested or flat return
            
            // Check common fields where HTML content might be stored
            if (rev.html) return rev.html;
            if (rev.content && typeof rev.content === 'string') return rev.content;
            if (rev.content && rev.content.html) return rev.content.html;
            // Extra fallback fields for various API versions
            if (rev.source) return rev.source;
            if (rev.code) return rev.code;
            if (rev.files && rev.files['index.html']) {
                 const f = rev.files['index.html'];
                 return typeof f === 'string' ? f : f.content;
            }
        }
    } catch (e) {
        console.warn("[API] Revision metadata fetch error:", e);
    }

    // 2. Fallback: Dedicated HTML Endpoint
    try {
        console.log(`[API] Attempting fallback to direct HTML endpoint...`);
        // Remove Content-Type header to avoid 403 on some endpoints
        const response = await fetch(`${API_BASE}/projects/${projectId}/revisions/${version}/html`);
        
        if (response.ok) {
            const text = await response.text();
            if (text.trim().startsWith('{')) {
                try {
                    const json = JSON.parse(text);
                    if (json.content) return json.content;
                    if (json.html) return json.html;
                } catch(e) {
                    console.warn("[API] Failed to parse JSON response for HTML:", e);
                    // If it looks like JSON but failed to parse, it's likely corrupt metadata, NOT valid HTML.
                    // Return null to trigger fallback reconstruction rather than returning raw JSON string.
                    return null;
                }
                // If it parses as JSON but lacks content/html keys, it's not the HTML we want.
                return null; 
            }
            return text;
        }
        console.warn(`[API] Direct HTML fetch failed (${response.status}).`);
    } catch (e) {
        console.warn("[API] HTML fetch error:", e);
    }

    return null;
}

export function parseProjectIdentifier(input) {
    if (!input) return null;
    
    try {
        const url = new URL(input.startsWith('http') ? input : `https://${input}`);
        const pathname = url.pathname;

        const projectMatch = pathname.match(/^\/p\/([a-z0-9_-]{20})/);
        if (projectMatch) return { type: 'id', value: projectMatch[1] };

        const slugMatch = pathname.match(/^\/(@[^/]+)\/([^/]+)/);
        if (slugMatch) return { type: 'slug', username: slugMatch[1].substring(1), slug: slugMatch[2] };
        
        const cMatch = pathname.match(/^\/c\/([a-z0-9_-]{20})/);
        if (cMatch) return { type: 'id', value: cMatch[1] };

    } catch (e) { /* Not a URL */ }

    const atSlugMatch = input.match(/^@([^/]+)\/([^/]+)/);
    if (atSlugMatch) return { type: 'slug', username: atSlugMatch[1], slug: atSlugMatch[2] };

    const slugMatch = input.match(/^([a-zA-Z0-9_]{3,32})\/([a-zA-Z0-9-]{3,50})$/);
    if (slugMatch) return { type: 'slug', username: slugMatch[1], slug: slugMatch[2] };

    if (/^[a-z0-9_-]{20}$/.test(input)) return { type: 'id', value: input };

    throw new Error(`Invalid project identifier: "${input}".`);
}

export async function fetchProjectMetadata(identifier) {
    if (identifier.type === 'id') {
        return getProjectById(identifier.value);
    } else {
        return getProjectBySlug(identifier.username, identifier.slug);
    }
}

// Minimal 1x1 Transparent PNG
const EMPTY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
]);

// Minimal Silence WAV (44 bytes)
const EMPTY_WAV = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
  0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x44, 0xac, 0x00, 0x00, 0x88, 0x58, 0x01, 0x00,
  0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00
]);

// Helper: Process array in chunks to avoid rate limiting
async function mapLimit(items, limit, fn) {
    const results = [];
    const chunks = [];
    for (let i = 0; i < items.length; i += limit) {
        chunks.push(items.slice(i, i + limit));
    }
    for (const chunk of chunks) {
        const chunkResults = await Promise.all(chunk.map(fn));
        results.push(...chunkResults);
    }
    return results;
}

export async function processAssets(assetList, projectId, version) {
    const files = {};
    const encoder = new TextEncoder();

    if (!assetList || !Array.isArray(assetList)) {
        return files;
    }

    const processItem = async (asset) => {
        if (!asset.path) return;
        
        const path = asset.path.replace(/^(\.|\/)+/, ''); // Clean path
        if (path.endsWith('/')) return; // Skip explicitly marked directories

        // 1. Try to get content from the list object directly (if populated)
        if (typeof asset.content === 'string' && asset.content.length > 0) {
            files[path] = encoder.encode(asset.content);
            return;
        }

        if (asset.content && typeof asset.content === 'object') {
            files[path] = encoder.encode(JSON.stringify(asset.content));
            return;
        }

        // 2. If content is empty, decide how to fetch it
        // Text files: Try the API Content Endpoint first (more reliable than CDN for raw text sometimes)
        // Binary files: Try the CDN URL (usually faster/better for media)
        
        let fetchedContent = null;
        
        // Is it likely a text/code file?
        const isText = /\.(html|js|mjs|jsx|ts|tsx|css|json|txt|md|xml|svg|csv)$/i.test(path);

        if (isText && projectId && version) {
             try {
                 // Try fetching from the official content endpoint
                 const ab = await getAssetContent(projectId, version, path);
                 if (ab && ab.byteLength > 0) {
                     files[path] = new Uint8Array(ab);
                     return;
                 }
             } catch(e) {
                 console.warn(`[Asset] API Content fetch failed for ${path}, falling back to URL`, e);
             }
        }
        
        // 3. Fallback / Standard: URL Fetching (CDN)
        let loaded = false;

        if (asset.url) {
            try {
                // Handle relative URLs by resolving against websim.ai if seemingly external, or origin
                let fetchUrl = asset.url;
                try {
                    // If it's a relative path starting with /, assume it matches the API source (WebSim)
                    // unless we are actually running ON websim (window.location.hostname checks)
                    if (fetchUrl.startsWith('/') && !window.location.hostname.includes('websim')) {
                        fetchUrl = `https://websim.ai${fetchUrl}`;
                    } else {
                        fetchUrl = new URL(asset.url, window.location.origin).href;
                    }
                } catch(e) { /* ignore invalid url */ }
                
                // Add delay jitter
                await new Promise(r => setTimeout(r, Math.random() * 50));

                const res = await fetch(fetchUrl);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);

                const blob = await res.arrayBuffer();
                
                // Validate content
                if (/\.(mp3|wav|ogg|glb|gltf|png|jpg|jpeg|gif)$/i.test(path)) {
                    // Check types
                    const contentType = res.headers.get('content-type');
                    if (contentType && (contentType.includes('text/html') || contentType.includes('application/json') || contentType.includes('application/xml'))) {
                        throw new Error(`Received invalid content-type: ${contentType}`);
                    }
                    // Sniff for Error Signatures (XML, HTML, JSON)
                    if (blob.byteLength > 0) {
                        const header = new Uint8Array(blob.slice(0, 100));
                        const textHeader = new TextDecoder().decode(header).trim().toLowerCase();
                        if (textHeader.startsWith('<!doctype') || 
                            textHeader.startsWith('<html') || 
                            textHeader.startsWith('<?xml') || 
                            textHeader.startsWith('{') ||
                            textHeader.includes('accessdenied') ||
                            textHeader.includes('error')) {
                                throw new Error(`Content sniffer detected text/error signature`);
                        }
                    }
                }

                files[path] = new Uint8Array(blob);
                loaded = true;
            } catch (e) {
                console.warn(`[Asset Warning] CDN load failed for ${path}:`, e.message);
            }
        }

        // 3.5 Secondary Fallback: Try API Content Endpoint for ALL files if CDN failed
        // This is crucial for binary assets that are private or have expired CDN links
        if (!loaded && projectId && version) {
             try {
                 // console.log(`[Asset] Attempting API content fallback for ${path}...`);
                 const ab = await getAssetContent(projectId, version, path);
                 if (ab && ab.byteLength > 0) {
                     // Sniff again to be sure we didn't get an API error page
                     if (/\.(mp3|wav|ogg|glb|gltf|png|jpg|jpeg|gif)$/i.test(path)) {
                        const header = new Uint8Array(ab.slice(0, 50));
                        const textHeader = new TextDecoder().decode(header).trim().toLowerCase();
                        // Verify it's not an error response
                        if (!textHeader.startsWith('<!doctype') && !textHeader.startsWith('<html') && !textHeader.includes('accessdenied') && !textHeader.startsWith('{')) {
                             files[path] = new Uint8Array(ab);
                             loaded = true;
                        }
                     } else {
                         // Text files handled blindly (we want the content even if it looks like errors sometimes)
                         files[path] = new Uint8Array(ab);
                         loaded = true;
                     }
                 }
             } catch(e) {
                 console.warn(`[Asset] API Content fallback failed for ${path}`, e);
             }
        }

        if (loaded) return;

        // Fallback for missing code files
        if (isText && !loaded) {
             console.warn(`[Asset] Creating empty placeholder for missing code file: ${path}`);
             files[path] = encoder.encode(`// Missing file: ${path}\n// Failed to download from WebSim.`);
        }

        // 4. Default Fail-safes
        if (/\.(mp3|wav|ogg)$/i.test(path)) {
            files[path] = EMPTY_WAV;
        } else if (/\.(png|jpg|jpeg|gif)$/i.test(path)) {
            files[path] = EMPTY_PNG;
        } else if (isText) {
             // If we failed to get text content, do NOT create an empty file, 
             // because an empty JS file might break imports. 
             // Better to let it be missing so the bundler warns or we handle it elsewhere.
             // BUT, if it's index.html, we might want to handle it.
             if (path === 'index.html') {
                 console.error("Critical: Failed to fetch index.html");
             }
        }
    };

    // Limit concurrency (increased to 10 for faster batch processing)
    await mapLimit(assetList, 10, processItem);
    return files;
}

