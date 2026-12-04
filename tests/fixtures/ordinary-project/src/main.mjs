import { pathToFileURL } from 'node:url';

export function formatGreeting(name = 'world') {
  return `Hello, ${name}!`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(formatGreeting(process.argv[2]));
}
