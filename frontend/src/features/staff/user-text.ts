/** Plain text rules of the Users screen, kept free of React so they are easy to test. */

/** The server's own sentence; the technical "phone: Value error, " lead-in of a form check is dropped so the person reads plain words. */
export function plainServerText(message: string): string {
  return message.replace(/(^|; )(?:[\w.]+: )?Value error, /g, '$1')
}
