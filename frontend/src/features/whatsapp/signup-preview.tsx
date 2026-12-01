import { useEffect, useState } from 'react'
import { Button } from '@/shared/ui/primitives'

const appId = '1019614477167805'
const configId = '3346279895762795'

type SDK = {
  init: (options: object) => void
  login: (callback: (result: { authResponse?: { code?: string } }) => void, options: object) => void
}

/** Administrator preview only. This does not provision a production channel. */
export function SignupPreview() {
  const [sdk, setSdk] = useState<SDK>()
  const [status, setStatus] = useState('Loading Meta signup…')
  const [account, setAccount] = useState('')
  useEffect(() => {
    const script = document.createElement('script')
    script.src = 'https://connect.facebook.net/en_US/sdk.js'
    script.async = true
    script.onload = () => {
      const fb = (window as Window & { FB?: SDK }).FB
      if (!fb) { setStatus('Meta signup could not load.'); return }
      try { fb.init({ appId, version: 'v24.0', xfbml: false }) } catch { setStatus('Meta signup failed to initialize. Reload this page to retry.'); return }
      setSdk(fb)
      setStatus('')
    }
    script.onerror = () => setStatus('Meta signup could not load.')
    function receive(event: MessageEvent) {
      if (!['https://www.facebook.com', 'https://web.facebook.com'].includes(event.origin)) return
      try {
        const result = typeof event.data === 'string' ? JSON.parse(event.data) : event.data
        if (result?.type === 'WA_EMBEDDED_SIGNUP' && result.event === 'FINISH' && /^\d+$/.test(result.data?.waba_id)) {
          setAccount(String(result.data.waba_id))
        }
      } catch { /* Ignore unrelated browser messages. */ }
    }
    window.addEventListener('message', receive)
    document.head.appendChild(script)
    return () => { script.onload = null; script.onerror = null; script.remove(); window.removeEventListener('message', receive) }
  }, [])
  return <section aria-label="Care India signup preview">
    <Button disabled={!sdk} onClick={() => {
      setAccount('')
      setStatus('Opening Meta signup. If no window appears, allow pop-ups for this site and try again.')
      try { sdk?.login(result => setStatus(result.authResponse?.code ? 'Authorization returned. Test only; no channel was activated.' : 'Authorization was not completed.'), {
        config_id: configId, response_type: 'code', override_default_response_type: true, extras: { sessionInfoVersion: '3' },
      }) } catch { setStatus('Meta could not start signup. Reload this page and try again.') }
    }}>Test Care India signup</Button>
    <p role="status">{status}{account && ` WhatsApp Business Account: ${account}`}</p>
  </section>
}
