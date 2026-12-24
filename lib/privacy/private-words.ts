// Words that say something private is meant. Fields on a page and the names of
// values in requests share them. Each one is a part of a regular expression for
// whole words of a name that `words` has split.

/** Secrets. */
export const SECRET_WORDS = ['(?:api|secret|private|access) ?key', 'mnemonic\\w*', '(?:seed|recovery) ?phrase', 'pw', 'mdp', 'clave'];

/** Names somebody signs in with or is reached by, in other languages. */
export const FOREIGN_NAMES = [
  'benutzer(?:name|kennung)', 'usuario', 'identifiant', 'utilisateur', '(?:nome )?utente', 'gebruikersnaam', 'correo', 'courriel', 'adresse mail',
  'telefon(?:nummer|o|e)?', 'handynummer',
];

/** Codes for one sign-in. */
export const CODE_WORDS = [
  't?otp\\w*', 'otc', 'one ?time ?(?:code|pin)',
  '(?:verification|verify|security|confirmation|authentication|authenticator|recovery|backup|access|login|sms|digit) ?codes?',
];

/** Cards, banks and the state. */
export const BANK_WORDS = [
  // cc-pan and indexed form names such as cards[0][number]. Board cards have titles too.
  'cc ?pan', 'cards (?:\\d+ )?(?:number|num|no|pan)',
  'cv[cnv]', 'ccv', 'csc', 'cc ?(?:number|num|no|name|given|additional|family|exp|type|month|year|cs?vc?)\\w*',
  'iban', 'bic', 'kontonummer', '(?:account|acct|routing) ?(?:number|num|no)', 'account ?holder', 'sort ?code',
  'social ?security', '\\w*ssn', 'ssn\\w*', 'ss (?:number|num|no)', 'aadha+r', '(?:tax|national) ?id', '(?:pan|licen[cs]e) ?(?:number|num|no)',
];

/** Split camelCase, snake_case, kebab-case and numbers into space-separated words. */
export function words(name: string): string {
  return simpleWords(name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2'));
}

/** The same without splitting capitals, so CARDno stays whole. */
export function simpleWords(name: string): string {
  return name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize() // Contraseña
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(?=\d)|(\d)(?=[A-Za-z])/g, '$& ')
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
}
