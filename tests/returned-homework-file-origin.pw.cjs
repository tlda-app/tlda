async page => {
  // Start in the real file frontend's StudentWork workspace, signed in as a
  // disposable student whose existing homework has been returned.
  const original = await page.evaluate(() => ({
    origin: location.origin,
    pathname: location.pathname,
    course: new URLSearchParams(location.search).get('course'),
    key: new URLSearchParams(location.search).get('pwtab'),
    workspace: new URLSearchParams(location.search).get('workspace'),
    pages: window.__TLDA_CONFIG__?.pages,
    storeOrigin: window.__TLDA_CONFIG__?.store?.http ? new URL(window.__TLDA_CONFIG__.store.http).origin : null,
  }));
  if (!original.key || !original.pathname.endsWith('/app.html') || original.workspace !== 'classroom-work' || original.pages !== 'files' || !original.storeOrigin || original.storeOrigin === original.origin) throw Error('Start through the pooled browser on a files-mode StudentWork entry with a distinct store origin');
  try {
    await page.getByRole('button', { name: 'Open table of contents', exact: true }).waitFor({ timeout: 60000 });
    await page.getByRole('button', { name: 'Open table of contents', exact: true }).click();
    const link = page.getByRole('link', { name: 'Open your returned homework', exact: true });
    await link.waitFor({ timeout: 60000 });
    const destination = await link.evaluate(el => {
      const url = new URL(el.href);
      return { origin: url.origin, pathname: url.pathname, course: url.searchParams.get('course'), privateProject: url.searchParams.get('privateProject'), page: url.searchParams.get('location') };
    });
    if (destination.origin !== original.origin || destination.pathname !== original.pathname || destination.course !== original.course || !destination.privateProject || !destination.page) throw Error('Returned homework leaves the file frontend: ' + JSON.stringify({ original, destination }));
    await link.click({ timeout: 15000 });
    await page.waitForURL(url => url.origin === original.origin && url.searchParams.get('privateProject') === destination.privateProject);
    const actual = await page.evaluate(() => {
      const params = new URLSearchParams(location.search);
      return { origin: location.origin, pathname: location.pathname, course: params.get('course'), privateProject: params.get('privateProject'), page: params.get('location') };
    });
    if (JSON.stringify(actual) !== JSON.stringify(destination)) throw Error('Returned homework did not keep its recorded frontend coordinates');
    return { original, destination, actual };
  } finally {
    await page.evaluate(key => { document.title = 'pwtab=' + key; }, original.key);
  }
}
