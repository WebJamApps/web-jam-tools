// URL query-parameter cases from the secret-guards design. All values are local test fixtures.
import { variedFakeBody } from "./varied_fake_value.ts";

const providerFixture = "ghp_" + variedFakeBody(36, 66);
const queryLiteral = variedFakeBody(16, 63);
const queryUrl = "https://example.com/api";
const tokenQuery = queryUrl + "?" + "token=";
const shortPlaceholder = "<token>";
const webPlaceholder = "<web-token>";
const longPlaceholder = "<valid-web-token>";
const queryAlarm = "URL-embedded token/key/secret parameter with a literal value";
export const urlQueryCases = [
  ["inline Markdown", "Opening " + "\x60" + tokenQuery + webPlaceholder + "\x60 verifies", null],
  ["request path", "\x60GET /?" + "token=" + longPlaceholder + "\x60", null],
  ["short placeholder", 'curl "' + tokenQuery + shortPlaceholder + '"', null],
  ["API key name", queryUrl + "?" + "api_key=" + "<valid-app-key>", null],
  [
    "middle parameter",
    queryUrl + "?a=1&" + "secret=" + longPlaceholder + "&b=2",
    null,
  ],
  ["Markdown link", "[open](" + tokenQuery + webPlaceholder + ")", null],
  ["autolink", "<" + tokenQuery + webPlaceholder + ">", null],
  ["double-quoted value", tokenQuery + '"' + longPlaceholder + '"', null],
  ["single-quoted value", tokenQuery + "'" + longPlaceholder + "'", null],
  ["fragment", tokenQuery + webPlaceholder + "#start", null],
  ["closing period", "Open " + tokenQuery + webPlaceholder + ".", null],
  ["comma and space", "Visit " + tokenQuery + webPlaceholder + ", then reload.", null],
  ["placeholder words", 'curl "' + tokenQuery + 'YOUR_TOKEN_HERE"', null],
  ["ellipsis", 'curl "' + tokenQuery + '..."', null],
  ["shell variable", 'curl "' + tokenQuery + '$TOKEN"', null],
  ["plain literal", tokenQuery + queryLiteral, queryAlarm],
  ["literal in autolink", "<" + tokenQuery + queryLiteral + ">", queryAlarm],
  ["unclosed brackets", tokenQuery + "<" + queryLiteral, queryAlarm],
  ["bracketed prefix", tokenQuery + "<x>" + queryLiteral, queryAlarm],
  ["empty bracketed prefix", tokenQuery + "<>" + queryLiteral, queryAlarm],
  ["interior period", tokenQuery + "<x>." + queryLiteral, queryAlarm],
  ["bracketed suffix", tokenQuery + queryLiteral + "<x>", queryAlarm],
  ["bracketed prefix and suffix", tokenQuery + "<x>" + queryLiteral + "<y>", queryAlarm],
  ["quoted bracketed prefix", tokenQuery + '"<x>' + queryLiteral + '"', queryAlarm],
  ["quoted prefix and suffix", tokenQuery + '"<x>' + queryLiteral + '<y>"', queryAlarm],
  [
    "literal after placeholder",
    tokenQuery + webPlaceholder + "&api_key=" + queryLiteral,
    queryAlarm,
  ],
  ["nested brackets", tokenQuery + "<<" + queryLiteral + ">>", queryAlarm],
  ["bracketed provider token", tokenQuery + "<" + providerFixture + ">", "GitHub token"],
] as const;
