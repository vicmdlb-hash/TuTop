import assert from 'node:assert/strict';
import fs from 'node:fs';
import { redactTopiRemoteText } from '../src/lib/topiPrivacy.ts';

// Remote Topi receives user-entered text, not only structured public listing fields.
const samples = [
  ['Vivo en calle 5 de Mayo 123, colonia Centro', '5 de Mayo 123'],
  ['Entregar en avenida Juárez número 45', 'Juárez número 45'],
  ['Mi dirección es privada los Pinos 24, por favor', 'los Pinos 24'],
];
// Long explicitly disclosed addresses must be redacted before clipping.
const longSyntheticAddress = 'A'.repeat(140) + 'SUFIJOFICTICIO';
for (const label of ['domicilio:', 'dirección=', 'dirección es']) {
  for (const separator of [',', ';']) {
    const value = redactTopiRemoteText(label + ' ' + longSyntheticAddress + separator + ' vendo libro');
    assert.equal(value.text, '[domicilio omitido]' + separator + ' vendo libro');
    assert(value.redactions.includes('address'));
    assert(!value.text?.includes('SUFIJOFICTICIO'));
  }
}
const longStreetAddress = redactTopiRemoteText('domicilio: calle Reforma 123 ' + longSyntheticAddress + '; vendo libro');
assert.equal(longStreetAddress.text, '[domicilio omitido]; vendo libro');
assert(longStreetAddress.redactions.includes('address'));
const clippedLongAddress = redactTopiRemoteText('X'.repeat(880) + ' domicilio: ' + longSyntheticAddress, 900);
assert(clippedLongAddress.redactions.includes('address'));
assert(!clippedLongAddress.text?.includes('AAAA'));
for (const [input, secret] of samples) {
  const output = redactTopiRemoteText(input);
  assert(!output.text?.includes(secret), `street address survived remote redaction: ${secret}`);
  assert(output.redactions.includes('address'), 'address redaction must be observable without logging PII');
}

// A Mexican interbank CLABE need not pass Luhn: do not let bank-account
// numbers enter a remote AI prompt merely because they are not card PANs.
const bankDetails = [
  ['Mi CLABE interbancaria: 032180000118359719, para el depósito', '032180000118359719'],
  ['Cuenta bancaria es 012345678901234567; no compartir', '012345678901234567'],
  ['Número de cuenta: 1234567890, para transferencias', '1234567890'],
];
for (const [input, secret] of bankDetails) {
  const redacted = redactTopiRemoteText(input);
  assert(!redacted.text?.includes(secret), 'labeled bank details must not enter remote Topi');
  assert(redacted.redactions.includes('card'), 'bank detail redaction must have privacy evidence');
}
for (const ordinary of [
  'Vendo un equipo con serie 123456789012345678',
  'Vendo memoria de 128 GB y batería de 5000 mAh',
]) {
  assert.equal(redactTopiRemoteText(ordinary).text, ordinary,
    'bank-details protection must preserve ordinary product details');
}
const productFacts = 'Vendo iPhone 13 de 128 GB en $12,500, batería 88%';
assert.equal(redactTopiRemoteText(productFacts).text, productFacts, 'ordinary product facts must remain');

const email = redactTopiRemoteText('contacto vendedor@example.com');
assert(!email.text?.includes('vendedor@example.com'));
assert(email.redactions.includes('email'));

// Natural-language disclosures must be redacted like colon/equal disclosures.
const naturalCodeAndTokenCases = [
  ['Mi OTP es 481593; ayuda', '481593', 'otp'],
  ['Mi código de verificación es 918274, no puedo entrar', '918274', 'otp'],
  ['Mi token es 12345678abcdefghi; necesito ayuda', '12345678abcdefghi', 'token'],
];
for (const [input, secret, kind] of naturalCodeAndTokenCases) {
  const result = redactTopiRemoteText(input);
  assert(!result.text?.includes(secret), `${kind} in natural-language disclosure must not reach remote AI`);
  assert(result.redactions.includes(kind), `missing ${kind} redaction evidence`);
}
assert.equal(redactTopiRemoteText('Vendo token de arcade, precio 200').text,
  'Vendo token de arcade, precio 200', 'ordinary product text must remain');


const clippingBoundaryCases = [
  ['X'.repeat(72) + ' cliente@example.com', 'email', 'cliente@'],
  ['X'.repeat(72) + ' 2461234567', 'phone', '246123'],
  ['X'.repeat(72) + ' avenida Reforma 123', 'address', 'avenida'],
  ['X'.repeat(72) + ' sk-proj-abcdefghijklmnop12345', 'token', 'sk-proj'],
];
for (const [input, label, exposed] of clippingBoundaryCases) {
  const output = redactTopiRemoteText(input, 80);
  assert(output.redactions.includes(label),
    `remote redactor must detect ${label} even when its span crosses the outbound limit`);
  assert(!output.text?.includes(exposed),
    `remote redactor must not expose a partial ${label} before clipping`);
  assert((output.text?.length || 0) <= 80, 'remote text must respect its outbound cap');
}
assert.equal(redactTopiRemoteText('Vendo laptop con 256 GB', 80).text, 'Vendo laptop con 256 GB',
  'safe product text remains unchanged');


const disguisedAddress = redactTopiRemoteText('Entregar en zona Reforma 123, por favor');
assert(!disguisedAddress.text?.includes('Reforma 123'),
  'an unprefixed house number disguised as an approximate zone must be omitted');
assert(disguisedAddress.redactions.includes('address'));
const disguisedColonyAddress = redactTopiRemoteText('Paso por colonia Los Pinos 24');
assert(!disguisedColonyAddress.text?.includes('Los Pinos 24'));
assert(disguisedColonyAddress.redactions.includes('address'));
for (const coarse of ['Cuarto en zona centro a 10 min del campus', 'Cuarto en zona 20 de Noviembre', 'Zona centro 24/7']) {
  const result = redactTopiRemoteText(coarse);
  assert.equal(result.text, coarse, 'do not mask valid neighborhood, distance or availability facts');
}


const labeledCredentials = [
  ['Mi contraseña: ClaveSegura9347, vendo bicicleta', 'ClaveSegura9347'],
  ['Mi password=AbcX9300!; busco una laptop', 'AbcX9300!'],
  ['Mi PIN: 8877, necesito comprar algo', '8877'],
  ['Clave de acceso: correct horse battery staple; no publicar', 'horse battery staple'],
  ['Mi contraseña es ClaveSegura9347, vendo bicicleta', 'ClaveSegura9347'],
  ['Mi PIN de acceso es 8877, necesito comprar algo', '8877'],
  ['Mi clave secreta es correct horse battery staple; no publicar', 'horse battery staple'],
];
for (const [input, secret] of labeledCredentials) {
  const output = redactTopiRemoteText(input);
  assert(!output.text?.includes(secret), 'labeled credential must not be sent to remote AI');
  assert(output.redactions.includes('credential'), 'labeled credential must produce redaction evidence');
}
// Short explicitly labeled credentials must be removed regardless of length.
for (const [input, expected] of [
  ['password=xy; ayuda', '[credencial omitida]; ayuda'],
  ['clave secreta es Z, ayuda', '[credencial omitida], ayuda'],
  ['PIN:7; ayuda', '[credencial omitida]; ayuda'],
  ['contraseña:abc', '[credencial omitida]'],
]) {
  const result = redactTopiRemoteText(input);
  assert.equal(result.text, expected);
  assert(result.redactions.includes('credential'));
}
assert.equal(redactTopiRemoteText('password: ; ayuda').text, 'password: ; ayuda',
  'an empty labeled field must not consume unrelated text');
const productUnchanged = 'Vendo router con clave WiFi impresa en la caja y 4 puertos';
assert.equal(redactTopiRemoteText(productUnchanged).text, productUnchanged,
  'ordinary product description should not be mistaken for a disclosed credential');

// Quoted configuration values can contain delimiters and escaped quotes.
// Use synthetic fixtures only; remote providers remain disabled.
for (const [input, fragment, kind, expected] of [
  ['{"password":"synthetic,secret;tail","product":"book"}', 'synthetic,secret;tail', 'credential', '{[credencial omitida],"product":"book"}'],
  ['{"access_token":"fixtureTokenAlpha123","item":"book"}', 'fixtureTokenAlpha123', 'token', '{[token omitido],"item":"book"}'],
  ['{"PIN":"7","item":"book"}', '"7"', 'credential', '{[credencial omitida],"item":"book"}'],
  [String.raw`{"password":"fake\"quoted,tail","product":"book"}`, 'quoted,tail', 'credential', '{[credencial omitida],"product":"book"}'],
  ['{"password":"unclosedFixtureTail', 'unclosedFixtureTail', 'credential', '{[credencial omitida]'],
  ['{"otp":"987","item":"book"}', '"987"', 'otp', '{[código omitido],"item":"book"}'],
]) {
  const masked = redactTopiRemoteText(input);
  assert.equal(masked.text, expected);
  assert(!masked.text?.includes(fragment));
  assert(masked.redactions.includes(kind));
}
const ordinaryJson = '{"product":"router","password_hint":"not supplied","price":200}';
assert.equal(redactTopiRemoteText(ordinaryJson).text, ordinaryJson);
const quotedBoundary = redactTopiRemoteText('X'.repeat(75) + ' {"password":"fixtureTail"}', 80);
assert(quotedBoundary.redactions.includes('credential'));
assert(!quotedBoundary.text?.includes('fixtureTail'));
assert((quotedBoundary.text?.length || 0) <= 80);


// Numeric JSON values (including an unfinished numeric field) must also be masked.
for (const [input, fragment, kind, expected] of [
  [
    "{\"pin\":713,\"product\":\"book\"}",
    "713",
    "credential",
    "{[credencial omitida],\"product\":\"book\"}"
  ],
  [
    "{\"otp\":8412,\"product\":\"book\"}",
    "8412",
    "otp",
    "{[código omitido],\"product\":\"book\"}"
  ],
  [
    "{\"password\":5321,\"product\":\"book\"}",
    "5321",
    "credential",
    "{[credencial omitida],\"product\":\"book\"}"
  ],
  [
    "{\"access_token\":12873,\"product\":\"book\"}",
    "12873",
    "token",
    "{[token omitido],\"product\":\"book\"}"
  ],
  [
    "{\"PIN\":-7.25e+3}",
    "-7.25e+3",
    "credential",
    "{[credencial omitida]}"
  ],
  [
    "{\"otp\":987",
    "987",
    "otp",
    "{[código omitido]"
  ]
]) {
  const masked = redactTopiRemoteText(input);
  assert.equal(masked.text, expected);
  assert(!masked.text?.includes(fragment));
  assert(masked.redactions.includes(kind));
}
assert.equal(redactTopiRemoteText('{"price":713,"product":"book"}').text, '{"price":713,"product":"book"}');

// Topi Help previously truncated typed text before using this redactor.
// Every span crossing its 900-character outbound limit must be fully detected.
const helpService = fs.readFileSync('src/services/topiConsumerSupport.ts', 'utf8');
const helpNormalizer = helpService.slice(
  helpService.indexOf('function safeQuestion('), helpService.indexOf('function resolveRoute('),
);
assert(helpNormalizer.includes('function safeQuestion('), 'support question normalizer must exist');
assert.doesNotMatch(helpNormalizer, /\.slice\(0,\s*900\)/,
  'Topi Help must not clip its question before PII redaction');
assert.match(helpService, /redactTopiRemoteText\(clean,\s*900\)/,
  'remote support text must still enforce the 900-character cap after redaction');
const helpBoundaryCases = [
  ['X'.repeat(892) + ' correo@example.com', 'email', 'correo@'],
  ['X'.repeat(892) + ' 2461234567', 'phone', '246123'],
  ['X'.repeat(892) + ' OTP: 481593', 'otp', '481593'],
  ['X'.repeat(892) + ' sk-proj-abcdefghijklmnop12345', 'token', 'sk-proj'],
  ['X'.repeat(892) + ' calle Reforma 123', 'address', 'Reforma'],
  ['X'.repeat(892) + ' mi contraseña es ClaveSegura9347', 'credential', 'ClaveSegura'],
  ['X'.repeat(892) + ' mi OTP es 481593', 'otp', '481593'],
  ['X'.repeat(892) + ' mi token es 12345678abcdefghi', 'token', '12345678abcdefghi'],
];
for (const [input, redaction, fragment] of helpBoundaryCases) {
  const sanitized = redactTopiRemoteText(input, 900);
  assert(sanitized.redactions.includes(redaction), `missing Topi Help ${redaction} boundary redaction`);
  assert(!sanitized.text?.includes(fragment), `partial ${redaction} leaked into Topi Help prompt`);
  assert((sanitized.text?.length || 0) <= 900, 'Topi Help must retain its outbound size limit');
}

console.log('PASS Topi remote text address redaction (source-only; no provider or device acceptance)');
