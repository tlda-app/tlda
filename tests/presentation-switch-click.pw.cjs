async page => {
  const original = await page.evaluate(() => ({ path: location.pathname, key: new URLSearchParams(location.search).get('pwtab') }));
  if (!original.key || original.path.endsWith('/app.html')) throw new Error('Start on the native static page through tlda-dev pw goto');
  try {
    await page.getByRole('link', { name: 'App', exact: true }).click();
    await page.waitForURL(url => url.pathname.endsWith('/app.html'));
    const back = page.getByRole('link', { name: 'Static', exact: true });
    await back.waitFor({ timeout: 60000 });
    await back.click({ timeout: 10000 });
    await page.waitForURL(url => url.pathname === original.path);
    await page.getByRole('link', { name: 'App', exact: true }).waitFor();
  } finally {
    await page.evaluate(key => { document.title = `pwtab=${key}`; }, original.key);
  }
}
