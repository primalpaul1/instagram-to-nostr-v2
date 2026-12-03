<script lang="ts">
  import { isPlatformEnabled, PLATFORM_DISABLED_HINT } from '$lib/migrationStatus';
  import { onMount, onDestroy, tick } from 'svelte';
  import { wizard } from '$lib/stores/wizard';
  import {
    createConnectionURI,
    generateQRCode,
    generateSecret,
    generateLocalKeypair,
    waitForConnection,
    createSignerWithKnownPubkey,
    hexToNpub,
    closeConnection,
    type NIP46Connection
  } from '$lib/nip46';
  import { detectNostrExtension, getNIP07Pubkey } from '$lib/nip07';

  export let defaultPlatform: 'instagram' | 'tiktok' | 'twitter' | 'rss' = 'instagram';

  let handle = '';
  let feedUrl = '';
  let platform: 'instagram' | 'tiktok' | 'twitter' | 'rss' = isPlatformEnabled(defaultPlatform) ? defaultPlatform : 'instagram';

  let loading = false;
  let videoCount = 0;
  let articleCount = 0;
  let fetchedVideos: any[] = [];
  let fetchedPosts: any[] = [];
  let fetchedArticles: any[] = [];
  let fetchedFeedInfo: any = null;
  let fetchedProfile: any = null;
  let abortController: AbortController | null = null;

  // NIP-46 state
  let qrCodeDataUrl = '';
  let connectionSecret = '';
  let connectionURI = '';  // For QR code (no callback)
  let mobileConnectionURI = '';  // For mobile button (with callback)
  let localKeypair: { secretKey: string; publicKey: string } | null = null;
  let connectionStatus: 'idle' | 'waiting' | 'connected' | 'error' = 'idle';
  let connectionError = '';
  let pendingConnection: NIP46Connection | null = null;

  // NIP-07 (browser extension / in-app injected window.nostr) availability
  let nip07Available = false;

  // Mobile detection — used to swap the QR (desktop) for a Primal deep-link button (mobile).
  let isMobile = false;

  function detectMobile(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  }

  // Handle "Open Signer App" button click - save credentials before redirect
  function handleOpenSignerApp() {
    if (!localKeypair || !connectionSecret) return;

    // Save credentials for callback recovery
    localStorage.setItem('nip46_pending_main', JSON.stringify({
      localSecretKey: localKeypair.secretKey,
      localPublicKey: localKeypair.publicKey,
      secret: connectionSecret,
      timestamp: Date.now(),
      returnUrl: window.location.pathname
    }));

    // Redirect to signer app
    window.location.href = mobileConnectionURI;
  }

  onMount(async () => {
    isMobile = detectMobile();

    // Detect NIP-07 in parallel with NIP-46 init. Polls briefly so
    // late-injecting extensions (and in-app browsers like Keychat) are caught.
    detectNostrExtension().then(async (available) => {
      nip07Available = available;
      console.log('[HandleStep] NIP-07 available:', available);

      // Auto-login: if extension is present, try to fetch the pubkey immediately.
      // For previously-approved sites this is silent. For new sites the extension
      // shows its own approval prompt — same UX as clicking the button manually.
      // Failures are non-fatal: button stays visible as a fallback, no error state.
      if (available && $wizard.authMode === 'generate') {
        try {
          const pubkey = await getNIP07Pubkey();
          if (pendingConnection) {
            closeConnection(pendingConnection);
            pendingConnection = null;
          }
          wizard.setNIP46Connection(null, null);
          wizard.setAuthMode('nip07');
          wizard.setNIP07Pubkey(pubkey);
          connectionStatus = 'connected';
          console.log('[HandleStep] NIP-07 auto-login OK, pubkey:', pubkey.slice(0, 16) + '...');
        } catch (err) {
          console.log('[HandleStep] Auto-login skipped:', err);
        }
      }
    });

    console.log('[HandleStep] onMount, isMobile:', isMobile);
    console.log('[HandleStep] All localStorage keys:', Object.keys(localStorage));

    // Check for successful connection from callback page
    const connected = localStorage.getItem('nip46_connected');
    console.log('[HandleStep] nip46_connected:', connected ? JSON.parse(connected) : 'null');

    if (connected) {
      try {
        const data = JSON.parse(connected);
        const age = Date.now() - (data.timestamp || 0);
        const FIVE_MINUTES = 5 * 60 * 1000;

        console.log('[HandleStep] Connection age:', age, 'ms, valid:', age < FIVE_MINUTES);
        console.log('[HandleStep] bunkerPubkey from storage:', data.bunkerPubkey);
        console.log('[HandleStep] userPubkey from storage:', data.userPubkey);

        if (age < FIVE_MINUTES) {
          console.log('[NIP46] Restoring connection from callback...');
          connectionStatus = 'waiting';

          // Support both new format (bunkerPubkey/userPubkey) and old format (remotePubkey)
          const bunkerPubkey = data.bunkerPubkey || data.remotePubkey;
          const userPubkey = data.userPubkey || data.remotePubkey;

          // Recreate the signer with the saved credentials
          const connection = await createSignerWithKnownPubkey(data.localSecretKey, bunkerPubkey);

          pendingConnection = connection;
          connectionStatus = 'connected';

          wizard.setAuthMode('nip46');
          wizard.setNIP46Connection(connection, userPubkey);

          localStorage.removeItem('nip46_connected');
          console.log('[NIP46] Connection restored successfully!');
          return;
        }
      } catch (err) {
        console.error('[NIP46] Failed to restore connection:', err);
      }
      localStorage.removeItem('nip46_connected');
    }

    // Clean up any stale pending data
    localStorage.removeItem('nip46_pending_main');

    await initNIP46Connection();
  });

  onDestroy(() => {
    if (pendingConnection && $wizard.authMode !== 'nip46') {
      closeConnection(pendingConnection);
    }
  });

  async function initNIP46Connection() {
    try {
      connectionStatus = 'waiting';
      connectionError = '';

      localKeypair = generateLocalKeypair();
      connectionSecret = generateSecret();

      // QR code URI (no callback - for desktop scanning)
      connectionURI = createConnectionURI(localKeypair.publicKey, connectionSecret, false);
      // Mobile button URI (with callback - redirects back to home page after approval)
      // Use clean base URL as Primal team advised - they will redirect user back immediately
      mobileConnectionURI = createConnectionURI(localKeypair.publicKey, connectionSecret, true);

      qrCodeDataUrl = await generateQRCode(connectionURI);

      waitForPrimalConnection();
    } catch (err) {
      connectionStatus = 'error';
      connectionError = err instanceof Error ? err.message : 'Failed to initialize';
    }
  }

  async function waitForPrimalConnection() {
    if (!localKeypair || !connectionURI) return;

    console.log('[HandleStep] waitForPrimalConnection starting...');
    console.log('[HandleStep] localPublicKey:', localKeypair.publicKey);

    try {
      const connection = await waitForConnection(
        localKeypair.secretKey,
        connectionSecret,
        connectionURI,
        () => { connectionStatus = 'waiting'; }
      );

      console.log('[HandleStep] Connection established!');
      console.log('[HandleStep] remotePubkey:', connection.remotePubkey);

      pendingConnection = connection;
      connectionStatus = 'connected';

      // Clean up localStorage on successful connection
      localStorage.removeItem('nip46_pending_main');

      wizard.setAuthMode('nip46');
      wizard.setNIP46Connection(connection, connection.remotePubkey);
    } catch (err) {
      connectionStatus = 'error';
      connectionError = err instanceof Error ? err.message : 'Connection failed';
    }
  }

  async function handleExtensionLogin() {
    console.log('[HandleStep] Extension login clicked, window.nostr:', !!window.nostr);
    try {
      connectionError = '';
      const pubkey = await getNIP07Pubkey();
      console.log('[HandleStep] getPublicKey returned:', pubkey?.slice(0, 16) + '...');

      // Tear down any pending NIP-46 attempt — extension wins.
      if (pendingConnection) {
        closeConnection(pendingConnection);
        pendingConnection = null;
      }
      wizard.setNIP46Connection(null, null);

      wizard.setAuthMode('nip07');
      wizard.setNIP07Pubkey(pubkey);
      connectionStatus = 'connected';
      console.log('[HandleStep] NIP-07 login OK');
    } catch (err) {
      console.error('[HandleStep] NIP-07 login failed:', err);
      connectionStatus = 'error';
      connectionError = err instanceof Error ? err.message : 'Extension login failed';
    }
  }

  async function retryConnection() {
    if (pendingConnection) {
      closeConnection(pendingConnection);
      pendingConnection = null;
    }
    wizard.clearNIP46();
    await initNIP46Connection();
  }

  async function handleSubmit() {
    // Validate input based on platform
    if (platform === 'rss') {
      if (!feedUrl.trim()) return;
    } else {
      if (!handle.trim()) return;
    }

    loading = true;
    videoCount = 0;
    articleCount = 0;
    fetchedVideos = [];
    fetchedArticles = [];
    fetchedFeedInfo = null;
    fetchedProfile = null;
    abortController = new AbortController();
    wizard.setLoading(true);
    wizard.setError(null);

    try {
      let endpoint: string;

      if (platform === 'rss') {
        endpoint = `/api/rss-stream?feed_url=${encodeURIComponent(feedUrl.trim())}`;
      } else if (platform === 'tiktok') {
        const cleanHandle = handle.replace('@', '').trim();
        endpoint = `/api/tiktok-stream/${encodeURIComponent(cleanHandle)}`;
      } else if (platform === 'twitter') {
        const cleanHandle = handle.replace('@', '').trim();
        endpoint = `/api/twitter-stream/${encodeURIComponent(cleanHandle)}`;
      } else {
        const cleanHandle = handle.replace('@', '').trim();
        endpoint = `/api/videos-stream/${encodeURIComponent(cleanHandle)}`;
      }

      const response = await fetch(endpoint, {
        signal: abortController.signal
      });

      if (!response.ok) {
        throw new Error('Failed to fetch content');
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('Streaming not supported');
      }

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const jsonStr = line.slice(6);
            try {
              const data = JSON.parse(jsonStr);

              if (data.error) {
                throw new Error(data.error);
              }

              if (data.progress) {
                if (platform === 'rss') {
                  articleCount = data.count || 0;
                  if (data.articles) {
                    fetchedArticles = data.articles;
                  }
                  if (data.feed) {
                    fetchedFeedInfo = data.feed;
                  }
                } else {
                  videoCount = data.count;
                  if (data.videos) {
                    fetchedVideos = data.videos;
                  }
                  if (data.posts) {
                    fetchedPosts = data.posts;
                  }
                  if (data.profile) {
                    fetchedProfile = data.profile;
                  }
                }
              }

              if (data.done) {
                if (platform === 'rss') {
                  if (!data.articles || data.articles.length === 0) {
                    throw new Error('No articles found in this feed');
                  }

                  wizard.setContentType('articles');
                  wizard.setSourceType('rss');
                  wizard.setHandle(feedUrl.trim());
                  const mappedArticles = (data.articles || []).map((a: any) => ({ ...a, selected: true }));
                  wizard.setArticles(mappedArticles);
                  if (data.feed) {
                    wizard.setFeedInfo(data.feed);
                    // Set profile from feed author info
                    if (data.feed.author_name || data.feed.title) {
                      wizard.setProfile({
                        username: data.feed.author_name || data.feed.title,
                        display_name: data.feed.author_name || data.feed.title,
                        bio: data.feed.author_bio || data.feed.description,
                        profile_picture_url: data.feed.author_image || data.feed.image_url
                      });
                    }
                  }
                  // Always go directly to videos step
                  wizard.setStep('videos');
                  await tick();
                  return;
                } else {
                  if ((!data.videos || data.videos.length === 0) && (!data.posts || data.posts.length === 0)) {
                    throw new Error('No content found for this account');
                  }

                  const cleanHandle = handle.replace('@', '').trim();
                  wizard.setContentType('posts');
                  wizard.setSourceType(platform === 'tiktok' ? 'tiktok' : platform === 'twitter' ? 'twitter' : 'instagram');
                  wizard.setHandle(cleanHandle);
                  wizard.setVideos((data.videos || []).map((v: any) => ({ ...v, selected: false })));
                  wizard.setPosts((data.posts || []).map((p: any) => ({ ...p, selected: false })));
                  if (data.profile) {
                    wizard.setProfile(data.profile);
                  }
                }
                // Always go directly to videos step
                wizard.setStep('videos');
                return;
              }
            } catch (parseErr) {
              if (parseErr instanceof Error && parseErr.message !== 'Unexpected end of JSON input') {
                throw parseErr;
              }
            }
          }
        }
      }

      throw new Error('Stream ended unexpectedly');
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      wizard.setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      loading = false;
      abortController = null;
      wizard.setLoading(false);
    }
  }

  function handlePause() {
    if (!abortController) return;

    if (platform === 'rss') {
      if (articleCount === 0 && fetchedArticles.length === 0) return;

      abortController.abort();
      wizard.setContentType('articles');
      wizard.setSourceType('rss');
      wizard.setHandle(feedUrl.trim());
      const articles = fetchedArticles.length > 0 ? fetchedArticles : [];
      wizard.setArticles(articles.map((a: any) => ({ ...a, selected: true })));
      if (fetchedFeedInfo) {
        wizard.setFeedInfo(fetchedFeedInfo);
        // Set profile from feed author info
        if (fetchedFeedInfo.author_name || fetchedFeedInfo.title) {
          wizard.setProfile({
            username: fetchedFeedInfo.author_name || fetchedFeedInfo.title,
            display_name: fetchedFeedInfo.author_name || fetchedFeedInfo.title,
            bio: fetchedFeedInfo.author_bio || fetchedFeedInfo.description,
            profile_picture_url: fetchedFeedInfo.author_image || fetchedFeedInfo.image_url
          });
        }
      }
    } else {
      if (fetchedVideos.length === 0 && fetchedPosts.length === 0) return;

      const cleanHandle = handle.replace('@', '').trim();
      abortController.abort();

      wizard.setContentType('posts');
      wizard.setSourceType(platform === 'tiktok' ? 'tiktok' : platform === 'twitter' ? 'twitter' : 'instagram');
      wizard.setHandle(cleanHandle);
      wizard.setVideos(fetchedVideos.map((v: any) => ({ ...v, selected: false })));
      wizard.setPosts(fetchedPosts.map((p: any) => ({ ...p, selected: false })));
      if (fetchedProfile) {
        wizard.setProfile(fetchedProfile);
      }
    }
    // Always go directly to videos step
    wizard.setStep('videos');
  }
</script>

<div class="handle-step">
  <div class="hero-section">
    {#if platform === 'rss'}
      <h2>Enter your RSS feed URL</h2>
      <p class="subtitle">We'll import your articles so you can own them forever on Primal</p>
    {:else}
      <h2>Enter your {platform === 'tiktok' ? 'TikTok' : platform === 'twitter' ? 'Twitter/X' : 'Instagram'} handle</h2>
      <p class="subtitle">We'll find your posts so you can own them forever on Primal</p>
    {/if}
  </div>

  <div class="platform-selector">
    <button
      type="button"
      class="platform-btn"
      class:active={platform === 'instagram'}
      on:click={() => platform = 'instagram'}
      disabled={loading}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <path d="M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z"/>
      </svg>
      Insta
    </button>
    <button
      type="button"
      class="platform-btn"
      class:active={platform === 'tiktok'}
      on:click={() => platform = 'tiktok'}
      disabled={loading || !isPlatformEnabled('tiktok')}
      title={isPlatformEnabled('tiktok') ? undefined : PLATFORM_DISABLED_HINT}
      aria-disabled={!isPlatformEnabled('tiktok')}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-5.2 1.74 2.89 2.89 0 0 1 2.31-4.64 2.93 2.93 0 0 1 .88.13V9.4a6.84 6.84 0 0 0-1-.05A6.33 6.33 0 0 0 5 20.1a6.34 6.34 0 0 0 10.86-4.43v-7a8.16 8.16 0 0 0 4.77 1.52v-3.4a4.85 4.85 0 0 1-1-.1z"/>
      </svg>
      TikTok
    </button>
    <button
      type="button"
      class="platform-btn"
      class:active={platform === 'twitter'}
      on:click={() => platform = 'twitter'}
      disabled={loading || !isPlatformEnabled('twitter')}
      title={isPlatformEnabled('twitter') ? undefined : PLATFORM_DISABLED_HINT}
      aria-disabled={!isPlatformEnabled('twitter')}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/>
      </svg>
      Twitter
    </button>
    <button
      type="button"
      class="platform-btn"
      class:active={platform === 'rss'}
      on:click={() => platform = 'rss'}
      disabled={loading || !isPlatformEnabled('rss')}
      title={isPlatformEnabled('rss') ? undefined : PLATFORM_DISABLED_HINT}
      aria-disabled={!isPlatformEnabled('rss')}
    >
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <path d="M22.539 8.242H1.46V5.406h21.08v2.836zM1.46 10.812V24L12 18.11 22.54 24V10.812H1.46zM22.54 0H1.46v2.836h21.08V0z"/>
      </svg>
      Blog
    </button>
  </div>

  <form on:submit|preventDefault={handleSubmit}>
    {#if platform === 'rss'}
      <div class="input-wrapper url-input" class:focused={feedUrl.length > 0} class:loading>
        <svg class="url-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
        </svg>
        <input
          type="url"
          bind:value={feedUrl}
          placeholder="https://yourblog.substack.com/feed"
          disabled={loading}
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        {#if loading}
          <div class="input-spinner"></div>
        {/if}
      </div>
    {:else}
      <div class="input-wrapper" class:focused={handle.length > 0} class:loading>
        <span class="at-symbol">@</span>
        <input
          type="text"
          bind:value={handle}
          placeholder="username"
          disabled={loading}
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        {#if loading}
          <div class="input-spinner"></div>
        {/if}
      </div>
    {/if}

    <button type="submit" class="primary-btn" disabled={(platform === 'rss' ? !feedUrl.trim() : !handle.trim()) || loading}>
      {#if loading}
        <span class="btn-spinner"></span>
        <span class="btn-text">
          {#if platform === 'rss'}
            {#if articleCount > 0}
              Fetching... {articleCount} articles found
            {:else}
              Fetching articles...
            {/if}
          {:else}
            {#if videoCount > 0}
              Fetching... {videoCount} posts found
            {:else}
              Searching for content...
            {/if}
          {/if}
        </span>
      {:else}
        <span class="btn-text">{platform === 'rss' ? 'Fetch Articles' : 'Fetch Content'}</span>
        <svg class="btn-arrow" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M5 12h14M12 5l7 7-7 7"/>
        </svg>
      {/if}
    </button>

    {#if loading && platform === 'rss' && fetchedArticles.length > 0}
      <button type="button" class="secondary-btn" on:click={handlePause} on:touchend|preventDefault={handlePause}>
        Continue with {fetchedArticles.length} articles
      </button>
    {:else if loading && platform !== 'rss' && videoCount > 0}
      <button type="button" class="secondary-btn" on:click={handlePause}>
        Continue with {videoCount} posts
      </button>
    {/if}
  </form>

  <div class="divider">
    <span>Already on Nostr? Connect below first!</span>
  </div>

  <div class="primal-section">
    <div class="qr-container">
      {#if connectionStatus === 'connected'}
        <div class="connected-state">
          <div class="success-ring">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
              <path d="M20 6L9 17l-5-5"/>
            </svg>
          </div>
          <span class="connected-label">
            {$wizard.authMode === 'nip07' ? 'Connected via extension' : 'Connected'}
          </span>
          <code class="pubkey">
            {hexToNpub($wizard.nip46Pubkey || $wizard.nip07Pubkey || '').slice(0, 24)}...
          </code>
        </div>
      {:else if connectionStatus === 'error'}
        <div class="error-state">
          <p class="error-text">{connectionError}</p>
          <button class="retry-btn" on:click={retryConnection}>Try Again</button>
        </div>
      {:else}
        <div class="login-options">
          {#if nip07Available}
            <button type="button" class="extension-btn" on:click={handleExtensionLogin}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M9 12l2 2 4-4M7.835 4.697a3.42 3.42 0 0 0 1.946-.806 3.42 3.42 0 0 1 4.438 0 3.42 3.42 0 0 0 1.946.806 3.42 3.42 0 0 1 3.138 3.138 3.42 3.42 0 0 0 .806 1.946 3.42 3.42 0 0 1 0 4.438 3.42 3.42 0 0 0-.806 1.946 3.42 3.42 0 0 1-3.138 3.138 3.42 3.42 0 0 0-1.946.806 3.42 3.42 0 0 1-4.438 0 3.42 3.42 0 0 0-1.946-.806 3.42 3.42 0 0 1-3.138-3.138 3.42 3.42 0 0 0-.806-1.946 3.42 3.42 0 0 1 0-4.438 3.42 3.42 0 0 0 .806-1.946 3.42 3.42 0 0 1 3.138-3.138z"/>
              </svg>
              Log in with extension
            </button>
          {/if}

          {#if qrCodeDataUrl}
            {#if isMobile}
              <!-- Mobile: Primal deep-link button, no QR -->
              <button type="button" class="primal-login-btn" on:click={handleOpenSignerApp}>
                <img src="/primal-logo.png" alt="Primal" class="primal-logo" />
                Log in with Primal
              </button>
            {:else}
              <!-- Desktop: QR for cross-device scan -->
              <div class="qr-wrapper">
                <img src={qrCodeDataUrl} alt="Scan with Primal" class="qr-code" />
              </div>
              <div class="waiting-indicator">
                <div class="pulse-dot"></div>
                <span>Scan with your signer app</span>
              </div>
            {/if}
          {:else}
            <div class="loading-state">
              <div class="qr-spinner"></div>
              <span>Generating QR code...</span>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  </div>

  <div class="other-options">
    <h3>Other options</h3>
    <div class="option-buttons">
      <a href="/propose" class="option-btn propose-btn">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 5v14M5 12h14"/>
        </svg>
        <div class="option-text">
          <span class="option-title">Propose Content</span>
          <span class="option-desc">Propose content for existing nostr user</span>
        </div>
      </a>
      <a href="/gift" class="option-btn gift-btn">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/>
        </svg>
        <div class="option-text">
          <span class="option-title">Gift Freedom</span>
          <span class="option-desc">Create a nostr profile for someone else</span>
        </div>
      </a>
    </div>
  </div>

  <div class="how-it-works">
    <h3>How it works</h3>
    <div class="steps-list">
      <div class="step-item">
        <div class="step-icon">1</div>
        <span>We find your public posts</span>
      </div>
      <div class="step-item">
        <div class="step-icon">2</div>
        <span>You choose which ones to keep</span>
      </div>
      <div class="step-item">
        <div class="step-icon">3</div>
        <span>Your media is stored permanently</span>
      </div>
      <div class="step-item">
        <div class="step-icon">4</div>
        <span>You own your posts on Primal</span>
      </div>
    </div>
  </div>
</div>

<style>
  .handle-step {
    max-width: 480px;
    margin: 0 auto;
  }

  .hero-section {
    text-align: center;
    margin-bottom: 1.25rem;
  }

  h2 {
    font-size: 1.25rem;
    font-weight: 600;
    margin-bottom: 0.375rem;
    letter-spacing: -0.02em;
  }

  .subtitle {
    color: var(--text-secondary);
    font-size: 0.875rem;
  }

  .platform-selector {
    display: flex;
    gap: 0.5rem;
    justify-content: center;
    margin-bottom: 1rem;
  }

  .platform-btn {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--border-light);
    border-radius: 0.5rem;
    background: transparent;
    color: var(--text-secondary);
    font-size: 0.8125rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .platform-btn svg {
    flex-shrink: 0;
  }

  .platform-btn:hover:not(:disabled) {
    border-color: var(--text-secondary);
  }

  .platform-btn.active {
    border-color: var(--accent);
    background: rgba(147, 51, 234, 0.1);
    color: var(--accent);
  }

  .platform-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* Mobile responsive styles - keep all 4 buttons on one line */
  @media (max-width: 480px) {
    .platform-btn {
      padding: 0.5rem 0.5rem;
      font-size: 0.75rem;
      gap: 0.25rem;
    }

    .platform-btn svg {
      width: 16px;
      height: 16px;
    }
  }

  @media (max-width: 380px) {
    .platform-selector {
      gap: 0.25rem;
    }

    .platform-btn {
      padding: 0.4rem 0.4rem;
      font-size: 0.6875rem;
    }

    .platform-btn svg {
      width: 14px;
      height: 14px;
    }
  }

  form {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .input-wrapper {
    display: flex;
    align-items: center;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-light);
    border-radius: 0.75rem;
    padding: 0 1rem;
    transition: all 0.2s ease;
  }

  .input-wrapper:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px rgba(var(--accent-rgb), 0.15);
  }

  .input-wrapper.loading {
    opacity: 0.7;
  }

  .at-symbol {
    color: var(--text-muted);
    font-size: 1.125rem;
    font-weight: 500;
    margin-right: 0.25rem;
  }

  .url-icon {
    color: var(--text-muted);
    flex-shrink: 0;
    margin-right: 0.5rem;
  }

  .url-input input {
    font-size: 0.9375rem;
  }

  input {
    flex: 1;
    padding: 0.875rem 0;
    background: transparent;
    border: none;
    color: var(--text-primary);
    font-size: 1.125rem;
    font-weight: 500;
    outline: none;
  }

  input::placeholder {
    color: var(--text-muted);
  }

  .input-spinner {
    width: 1.25rem;
    height: 1.25rem;
    border: 2px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  .primary-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 0.875rem 1.5rem;
    background: var(--accent-gradient);
    border: none;
    border-radius: 0.75rem;
    color: white;
    font-size: 1rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .primary-btn:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 0 4px 20px rgba(var(--accent-rgb), 0.4);
  }

  .primary-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
    transform: none;
  }

  .btn-spinner {
    width: 1.125rem;
    height: 1.125rem;
    border: 2px solid rgba(255, 255, 255, 0.3);
    border-top-color: white;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  .btn-arrow {
    transition: transform 0.2s ease;
  }

  .primary-btn:hover:not(:disabled) .btn-arrow {
    transform: translateX(3px);
  }

  .secondary-btn {
    padding: 0.75rem 1.25rem;
    background: transparent;
    border: 1px solid var(--border-light);
    border-radius: 0.75rem;
    color: var(--text-primary);
    font-size: 0.9375rem;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .secondary-btn:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .divider {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin: 1.5rem 0;
  }

  .divider::before,
  .divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }

  .divider span {
    color: var(--text-muted);
    font-size: 0.8125rem;
    white-space: nowrap;
  }

  .primal-section {
    padding: 0;
  }

  .primal-header {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    margin-bottom: 0.5rem;
    font-weight: 600;
  }

  .primal-description {
    color: var(--text-secondary);
    font-size: 0.875rem;
    margin-bottom: 1.5rem;
  }

  .qr-container {
    display: flex;
    flex-direction: column;
    align-items: center;
    min-height: 240px;
    justify-content: center;
  }

  /* Tighter mobile layout */
  @media (max-width: 480px) {
    .qr-container {
      min-height: auto;
      padding: 0;
    }

    .mobile-waiting {
      margin-top: 0.75rem;
    }
  }

  .qr-wrapper {
    align-self: center;
    width: fit-content;
    padding: 0.75rem;
    background: white;
    border-radius: 0.75rem;
    box-shadow: 0 4px 24px rgba(0, 0, 0, 0.2);
  }

  .qr-code {
    display: block;
    width: 160px;
    height: 160px;
    border-radius: 0.375rem;
  }

  .waiting-indicator {
    align-self: center;
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-top: 1rem;
    color: var(--text-secondary);
    font-size: 0.8125rem;
  }

  .pulse-dot {
    width: 8px;
    height: 8px;
    background: var(--accent);
    border-radius: 50%;
    animation: pulse 1.5s ease-in-out infinite;
  }

  @keyframes pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.5; transform: scale(0.8); }
  }

  .loading-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
    color: var(--text-secondary);
    font-size: 0.875rem;
  }

  .qr-spinner {
    width: 2.5rem;
    height: 2.5rem;
    border: 3px solid var(--border);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }

  .connected-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.75rem;
  }

  .success-ring {
    width: 4rem;
    height: 4rem;
    background: linear-gradient(135deg, var(--success), #00A855);
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: white;
    animation: scaleIn 0.3s ease-out;
  }

  @keyframes scaleIn {
    from { transform: scale(0.5); opacity: 0; }
    to { transform: scale(1); opacity: 1; }
  }

  .connected-label {
    font-size: 1.125rem;
    font-weight: 600;
    color: var(--success);
  }

  .pubkey {
    font-size: 0.75rem;
    background: var(--bg-primary);
    padding: 0.5rem 1rem;
    border-radius: 0.5rem;
    color: var(--text-secondary);
  }

  .error-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
    text-align: center;
  }

  .error-text {
    color: var(--error);
    font-size: 0.875rem;
  }

  .retry-btn {
    padding: 0.5rem 1.25rem;
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    color: var(--text-primary);
    font-size: 0.875rem;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .retry-btn:hover {
    border-color: var(--accent);
    color: var(--accent);
  }

  .how-it-works {
    margin-top: 1.5rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
  }

  .how-it-works h3 {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 0.75rem;
  }

  .steps-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .step-item {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    color: var(--text-secondary);
    font-size: 0.8125rem;
  }

  .step-icon {
    width: 1.5rem;
    height: 1.5rem;
    background: var(--bg-tertiary);
    border: 1px solid var(--border);
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--accent);
    flex-shrink: 0;
  }

  .login-options {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 0.75rem;
    width: 100%;
  }

  /* Log in with extension button */
  .extension-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    width: 100%;
    padding: 0.875rem 1.5rem;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-light);
    border-radius: 0.75rem;
    color: var(--text-primary);
    font-size: 1rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.2s ease;
  }

  .extension-btn:hover {
    border-color: var(--accent);
    color: var(--accent);
    transform: translateY(-1px);
  }

  .extension-btn svg {
    flex-shrink: 0;
    color: var(--accent);
  }

  /* Login with Primal button */
  .primal-login-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    width: 100%;
    padding: 0.875rem 1.5rem;
    background: linear-gradient(135deg, #8B5CF6 0%, #A855F7 50%, #D946EF 100%);
    border: none;
    border-radius: 0.75rem;
    color: white;
    font-size: 1rem;
    font-weight: 600;
    cursor: pointer;
    text-decoration: none;
    transition: all 0.2s ease;
  }

  .primal-login-btn:hover {
    transform: translateY(-1px);
    box-shadow: 0 4px 20px rgba(139, 92, 246, 0.4);
  }

  .primal-login-btn:active {
    transform: translateY(0);
  }

  .primal-login-btn svg {
    flex-shrink: 0;
  }

  .primal-logo {
    width: 24px;
    height: 24px;
    flex-shrink: 0;
    border-radius: 50%;
  }

  .qr-divider {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 1rem 0;
    color: var(--text-muted);
    font-size: 0.75rem;
    width: 100%;
  }

  .qr-divider::before,
  .qr-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }

  .other-options {
    margin-top: 1.5rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
  }

  .other-options h3 {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: 0.75rem;
  }

  .option-buttons {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }

  .option-btn {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    background: var(--bg-tertiary);
    border: 1px solid var(--border-light);
    border-radius: 0.75rem;
    text-decoration: none;
    color: var(--text-primary);
    transition: all 0.2s ease;
  }

  .option-btn:hover {
    border-color: var(--accent);
    transform: translateY(-1px);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1);
  }

  .option-btn svg {
    flex-shrink: 0;
    color: var(--accent);
  }

  .option-text {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .option-title {
    font-weight: 600;
    font-size: 0.9375rem;
  }

  .option-desc {
    font-size: 0.8125rem;
    color: var(--text-secondary);
  }

  .propose-btn:hover svg {
    color: #10B981;
  }

  .gift-btn:hover svg {
    color: #F59E0B;
  }

  .rss-gift-btn:hover svg {
    color: #8B5CF6;
  }
</style>
