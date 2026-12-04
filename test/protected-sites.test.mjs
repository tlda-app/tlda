// protectedSites is a list of push URLs; a bad entry is named by its index.
import test from 'node:test'
import assert from 'node:assert/strict'

const { validateProtectedSites } = await import('../shared/protected-sites.mjs')

test('protectedSites validation names the bad field', () => {
  const site = 'https://example.com/course-owner/course-site.git'
  assert.deepEqual(validateProtectedSites([]), [])
  assert.deepEqual(validateProtectedSites([site, 'git@example.com:course-owner/test-site.git']), [site, 'git@example.com:course-owner/test-site.git'])
  assert.throws(() => validateProtectedSites(site, 'server.yaml'), /^Error: server\.yaml: "protectedSites" must be a list of push URLs/)
  assert.throws(() => validateProtectedSites({ urls: [site] }), /"protectedSites" must be a list/)
  assert.throws(() => validateProtectedSites([site, 7]), /protectedSites\[1\] must be a non-empty push URL string/)
  assert.throws(() => validateProtectedSites(['']), /protectedSites\[0\] must be a non-empty/)
  assert.throws(() => validateProtectedSites([` ${site}`]), /protectedSites\[0\] must be a push URL with no whitespace/)
  assert.throws(() => validateProtectedSites([site, site]), /protectedSites\[1\] repeats/)
})
