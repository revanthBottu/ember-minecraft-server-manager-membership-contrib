import { version } from '../../package.json';

const defaultContact = 'https://github.com/schekuri4/ember-minecraft-server-manager';
const configuredContact = process.env.EMBER_CONTACT_URL;
const contact = configuredContact && /^https:\/\/[^\s)]+$/.test(configuredContact) ? configuredContact : defaultContact;

/** Identifies the public application and provides a publisher contact to official APIs. */
export const USER_AGENT = `schekuri4/ember-minecraft-server-manager/${version} (${contact})`;
