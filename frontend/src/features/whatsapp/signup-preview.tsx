import { useEffect, useState } from 'react'
import { Button } from '@/shared/ui/primitives'

const appId = '1019614477167805'
const configId = '3346279895762795'

type SDK = {
  init: (options: object) => void
  login: (callback: (result: { authResponse?: { code?: string } }) => void, options: object) => void
}

let sdkPromise: Promise<SDK> | undefined

function loadSdk() {
  sdkPromise ??= new Promise<SDK>((resolve, reject) => {
    const browser = window as Window & { FB?: SDK; fbAsyncInit?: () => void }
    const script = document.createElement('script')
    const timeout = window.setTimeout(() => reject(new Error('Meta signup timed out. Reload to retry.')), 20000)
    browser.fbAsyncInit = () => {
      window.clearTimeout(timeout)
      try {
        const fb = browser.FB
        if (!fb) throw new Error('Meta signup could not load.')
        fb.init({ appId, version: 'v24.0', xfbml: false })
        resolve(fb)
      } catch (error) { reject(error) }
    }
    script.onerror = () => {
      window.clearTimeout(timeout)
      reject(new Error('Meta signup could not load. Reload to retry.'))
    }
    script.src = 'https://connect.facebook.net/en_US/sdk.js'
    script.async = true
    document.head.appendChild(script)
  })
  return sdkPromise
}

/** Administrator preview only. This does not provision a production channel. */
export function SignupPreview() {
  const [sdk, setSdk] = useState<SDK>()
  const [status, setStatus] = useState('Loading Meta signup…')
  const [account, setAccount] = useState('')
  useEffect(() => {
    let mounted = true
    loadSdk().then(fb => {
      if (mounted) { setSdk(fb); setStatus('') }
    }).catch(error => {
      if (mounted) setStatus(error instanceof Error ? error.message : 'Meta signup could not load.')
    })
    function receive(event: MessageEvent) {
      if (!['https://www.facebook.com', 'https://web.facebook.com'].includes(event.origin)) return
      try {
        const result = typeof event.data === 'string' ? JSON.parse(event.data) : event.data
        if (result?.type === 'WA_EMBEDDED_SIGNUP' && ['FINISH', 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'].includes(result.event) && /^\d+$/.test(result.data?.waba_id)) {
          setAccount(String(result.data.waba_id))
        }
      } catch { /* Ignore unrelated browser messages. */ }
    }
    window.addEventListener('message', receive)
    return () => { mounted = false; window.removeEventListener('message', receive) }
  }, [])
  function startSignup(existingBusinessApp: boolean) {
      setAccount('')
      setStatus('Opening Meta signup. If no window appears, allow pop-ups for this site and try again.')
      try { sdk?.login(result => setStatus(result.authResponse?.code ? 'Authorization returned. Test only; no channel was activated.' : 'Authorization was not completed.'), {
        config_id: configId, response_type: 'code', override_default_response_type: true, extras: {
          sessionInfoVersion: '3',
          ...(existingBusinessApp ? { featureType: 'whatsapp_business_app_onboarding' } : {}),
        },
      }) } catch { setStatus('Meta could not start signup. Reload this page and try again.') }
  }
  return <section aria-label="Care India signup preview">
    <Button disabled={!sdk} onClick={() => startSignup(false)}>Test Care India signup</Button>
    <Button disabled={!sdk} onClick={() => startSignup(true)}>Connect existing WhatsApp Business app</Button>
    <p role="status">{status}{account && ` WhatsApp Business Account: ${account}`}</p>
  </section>
}
