import { inDataBank } from '@/features/candidates/data-bank-assignment'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, Download, FileText, Link2, Mail, MapPin, MessageCircle, Pencil, Phone, Trash2, UserPlus, ListChecks, Lock } from 'lucide-react'
import { dateLabel, money } from '@/shared/lib/format'
import { newestFileVersions } from '@/shared/lib/document-files'
import { useStore } from '@/shared/state/crm-store'
import { WorkspaceLoading } from '@/shared/ui/page-loading'
import { homeDigits } from '@/shared/lib/agency'
import { waDigits } from '@/shared/lib/phone'
import { live } from '@/shared/state/live'
import { api } from '@/shared/api/client'
import type { Candidate } from '@/shared/model/types'
import { Badge, EmptyState, Panel, StatusPill } from '@/shared/ui/display'
import { Tabs } from '@/shared/ui/overlay'
import { Button } from '@/shared/ui/primitives'
import { FileLink } from '@/shared/ui/file-drop'
import { StageModal } from '@/features/workflow/components/stage-modal'
import { ApplicationFormButton } from '@/features/application-form/components/application-form-button'
import { extractFormDocuments } from '@/features/application-form/form-api'
import { PersonAvatar } from '@/features/workflow/components/person-avatar'
import { StageCaption, StageRail } from '@/features/workflow/components/stage-rail'
import { MapToOrderDialog } from '@/features/candidates/components/map-dialog'
import { CandidateSections, ProfileTabContext, TabGroup, type CandidateOcr } from '@/features/candidates/components/profile-sections'
import { ProfileCard } from '@/features/candidates/components/fact-section'
import { CandidateEditDialog } from '@/features/candidates/components/candidate-edit-dialog'
import { candidateReviewIssues } from '@/features/candidates/candidate-review'
import { buildProfileModel, type ContactChip, type ProfileFormat } from '@/features/candidates/profile-view'
import { loadApplicationForm } from '@/features/application-form/form-api'
import { passportExpiryNotice } from '@/features/candidates/passport-expiry'
import { EmailEvidenceHistory } from '@/features/inbox/email-evidence-history'
import { CandidateIntakeEvidence } from '@/features/candidates/components/candidate-intake-evidence'
import { DocumentList } from '@/features/candidates/components/profile-documents'
import { ReassignCandidatesDialog } from '@/features/staff/reassign-candidates-dialog'
import { canDeleteCandidate, linkedConversationId, mapToOrderBlocker } from '@/features/candidates/profile-actions'
import { canWorkCandidate, sharedEditNote, workRefusal } from '@/features/candidates/candidate-access'
import { DeleteCandidateDialog } from '@/features/candidates/components/delete-candidate-dialog'
import { conversationHref } from '@/features/whatsapp/chat-types'
import { LeadOriginBadge } from '@/features/leads/components/lead-origin-badge'
import '@/styles/candidate-v2.css'
import '@/styles/candidate-ids.css'

const FORMAT: ProfileFormat = { money: (amount) => money(amount), date: (value) => dateLabel(value) }

/* ------------------------------------------------------------------- Tab bar */

interface ProfileTab {
  id: string
  label: string
}

function useProfileTabs(root: RefObject<HTMLElement>) {
  const location = useLocation()
  const [tabs, setTabs] = useState<ProfileTab[]>([])
  const [selection, setSelection] = useState<{ key: string; id: string } | null>(null)

  // The panels stay mounted to preserve their state. Only panels with content get a tab.
  useLayoutEffect(() => {
    const container = root.current
    if (!container) return
    const found = [...container.querySelectorAll<HTMLElement>('[data-profile-tab]')]
      .filter((el) => el.childElementCount > 0)
      .map((el) => ({ id: el.id, label: el.dataset.profileTab ?? '' }))
    setTabs((previous) => (JSON.stringify(previous) === JSON.stringify(found) ? previous : found))
  })

  const anchor = location.hash.slice(1)
  const linkedTab = tabs.find(({ id }) => id === anchor || id === `profile-${anchor}`)
  const selectedTab = selection?.key === location.key ? tabs.find(({ id }) => id === selection.id) : undefined
  const active = (selectedTab ?? linkedTab ?? tabs[0])?.id ?? 'profile-details'

  useLayoutEffect(() => {
    if (!selectedTab) return
    const body = root.current
    const tabBar = body?.previousElementSibling
    if (body && tabBar && body.getBoundingClientRect().top < tabBar.getBoundingClientRect().bottom) {
      body.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
  }, [root, selectedTab])

  return { tabs, active, select: (id: string) => setSelection({ key: location.key, id }) }
}

/* ------------------------------------------------------------------ Identity */

const phoneDigits = (value: string) => value.replace(/[^\d+]/g, '')

function ContactChips({ contacts }: { contacts: ContactChip[] }) {
  const store = useStore()
  if (contacts.length === 0) return null
  const home = homeDigits(store.settings?.homeCallingCode)
  return (
    <ul className="cp-contacts">
      {contacts.map((contact) => {
        const icon = contact.kind === 'email' ? <Mail className="h-4 w-4 shrink-0" aria-hidden="true" /> : contact.kind === 'location' ? <MapPin className="h-4 w-4 shrink-0" aria-hidden="true" /> : contact.kind === 'whatsapp' ? <MessageCircle className="h-4 w-4 shrink-0" aria-hidden="true" /> : <Phone className="h-4 w-4 shrink-0" aria-hidden="true" />
        const body = <>{icon}<span>{contact.value}</span></>
        const href = contact.kind === 'email' ? `mailto:${contact.value}` : contact.kind === 'phone' ? `tel:${phoneDigits(contact.value)}` : contact.kind === 'whatsapp' ? (waDigits(contact.value, home) ? `https://wa.me/${waDigits(contact.value, home)}` : '') : ''
        return (
          <li key={`${contact.kind}-${contact.value}`} className="min-w-0 max-w-full">
            {href ? (
              <a href={href} target={contact.kind === 'whatsapp' ? '_blank' : undefined} rel="noreferrer" className="cp-contact">{body}</a>
            ) : (
              <span className="cp-contact">{body}</span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/* ---------------------------------------------------------------------- Page */

export default function CandidateProfilePage() {
  const { id } = useParams()
  const store = useStore()
  const navigate = useNavigate()
  const cand = store.candidates.find((c) => c.id === id)

  const [openApp, setOpenApp] = useState<string | null>(null)
  const [mapping, setMapping] = useState(false)
  const [editing, setEditing] = useState(false)
  const [reassigning, setReassigning] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [whatsappConversation, setWhatsappConversation] = useState<{ candidateId: string; conversationId: string } | null>(null)
  const refresh = useRef({ ensureFresh: store.ensureFresh, refresh: store.refresh })
  refresh.current = { ensureFresh: store.ensureFresh, refresh: store.refresh }
  const [loadedId, setLoadedId] = useState<string | null>(null)
  const [loadError, setLoadError] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!store.workspaceLoaded) return
    let live = true
    setLoadedId(null); setLoadError('')
    setOpenApp(null); setMapping(false); setEditing(false); setReassigning(false); setDeleting(false)
    const request = retry ? refresh.current.refresh({ keepCurrent: true }) : refresh.current.ensureFresh()
    request.then(() => {
      if (live) setLoadedId(id ?? null)
    }).catch(error => {
      if (live) setLoadError(error instanceof Error ? error.message : 'We could not load this candidate. Please try again.')
    })
    return () => { live = false }
  }, [id, retry, store.workspaceLoaded])

  // The stored OCR output is not in the bootstrap, so the profile fetches it for itself.
  const [ocr, setOcr] = useState<CandidateOcr>({})
  const [evidenceError, setEvidenceError] = useState('')
  const [evidenceLoading, setEvidenceLoading] = useState(false)
  const [evidenceRetry, setEvidenceRetry] = useState(0)
  // The URL starts the first evidence read. A later edit of that same candidate refreshes it.
  const previousCandidate = useRef(cand)
  useEffect(() => {
    const previous = previousCandidate.current
    previousCandidate.current = cand
    if (previous && cand && previous.id === cand.id && previous !== cand) setEvidenceRetry(n => n + 1)
  }, [cand])
  const [fullText, setFullText] = useState<{ id: string; text: string; documents: Candidate['documents']; candidate: Candidate } | null>(null)
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    setEvidenceLoading(true); setEvidenceError('')
    Promise.all([
      api.get<Candidate>(`/candidates/${id}`, { signal: controller.signal }),
      api.get<CandidateOcr>(`/candidates/${id}/ocr`, { signal: controller.signal }),
      // Provenance is deliberately optional: an older server or a transient
      // form read must never hide the profile. When present it prevents a
      // default zero being displayed as a confirmed "No experience".
      loadApplicationForm(id, {}, controller.signal).catch(() => null),
    ]).then(([profile, extracted, form]) => {
      if (!controller.signal.aborted) {
        const detail = { ...profile, fieldSources: form?.fieldSources ?? profile.fieldSources }
        setFullText({ id, text: profile.resumeText, documents: profile.documents, candidate: detail })
        setOcr(extracted ?? {})
      }
    }).catch(cause => {
      if (!controller.signal.aborted) setEvidenceError(cause instanceof Error ? cause.message : 'We could not load the documents. Please try again.')
    }).finally(() => { if (!controller.signal.aborted) setEvidenceLoading(false) })
    return () => controller.abort()
  }, [id, evidenceRetry])
  useEffect(() => { setOcr({}); setFullText(null) }, [id])
  // Live updates already refresh `cand` underneath an open form without touching what was typed (each dialog keeps
  // its own state). If a change from the server altered this candidate while a dialog is open, say so once.
  const dialogOpen = editing || mapping || reassigning || deleting || openApp !== null
  const dialogOpenRef = useRef(dialogOpen)
  dialogOpenRef.current = dialogOpen
  const liveChangeAt = useRef(0)
  const candidateApps = cand ? store.applicationsFor(cand.id) : null
  const fingerprint = useMemo(() => (cand ? JSON.stringify([cand, candidateApps]) : ''), [cand, candidateApps])
  const lastFingerprint = useRef(fingerprint)
  useEffect(() => live.subscribe(['candidates', 'applications', 'tasks'], () => { liveChangeAt.current = Date.now() }, { debounceMs: 0 }), [])
  useEffect(() => {
    const before = lastFingerprint.current
    lastFingerprint.current = fingerprint
    if (before && fingerprint && before !== fingerprint && dialogOpenRef.current && Date.now() - liveChangeAt.current < 8_000) {
      store.notify('Updated just now: the latest version of this candidate is loaded. Anything you have typed is untouched.')
    }
  }, [fingerprint])
  // The WhatsApp button exists only when a conversation is linked; one cheap read, never part of bootstrap.
  useEffect(() => {
    if (!id || !store.workspaceLoaded) return
    const controller = new AbortController()
    setWhatsappConversation(null)
    api.get<{ conversation: { id: string } | null }>(`/whatsapp/candidates/${id}/conversation`, { signal: controller.signal })
      .then(result => { const conversationId = linkedConversationId(result); if (!controller.signal.aborted && conversationId) setWhatsappConversation({ candidateId: id, conversationId }) })
      .catch(() => { /* No button is better than a misleading one. */ })
    return () => controller.abort()
  }, [id, store.workspaceLoaded, cand?.whatsapp, cand?.ownerId])

  const profileCandidate = useMemo(() => (cand && fullText && fullText.id === id
    ? { ...cand, ...fullText.candidate, documents: fullText.documents }
    : cand), [cand, fullText, id])
  const model = useMemo(() => (profileCandidate ? buildProfileModel(profileCandidate, ocr, FORMAT) : null), [profileCandidate, ocr])
  const bodyRef = useRef<HTMLDivElement>(null)
  const { tabs, active: activeTab, select: selectTab } = useProfileTabs(bodyRef)
  const [openedDocumentsFor, setOpenedDocumentsFor] = useState<string | null>(null)
  useEffect(() => {
    if (id && activeTab === 'profile-documents') setOpenedDocumentsFor(id)
  }, [id, activeTab])

  if (!store.workspaceLoaded) return <WorkspaceLoading error={store.workspaceError} onRetry={store.retryWorkspace} variant="detail" />

  if (loadedId !== id) {
    return <Panel><p role={loadError ? 'alert' : 'status'} className="text-sm text-ink-500">{loadError || 'Loading the candidate…'}</p>
      {loadError && <Button className="mt-3" onClick={() => setRetry(value => value + 1)}>Try again</Button>}</Panel>
  }
  if (!cand || !model) {
    return (
      <EmptyState
        title="We could not find this candidate"
        description="They may have been combined with another candidate."
        action={<Button onClick={() => navigate('/data-bank')}>Back to Data Bank</Button>}
      />
    )
  }
  const displayCandidate = profileCandidate ?? cand

  const owner = store.user(cand.ownerId)
  const apps = store.applicationsFor(cand.id)
  const active = apps.find((a) => a.status === 'active')
  const deployed = apps.some((a) => a.status === 'deployed') || cand.status === 'deployed'
  const canWork = canWorkCandidate(store.me, cand)
  // In the Data Bank a recruiter edits (profile, documents) and deletes like an Admin or MD; process work stays the owner's.
  const banked = inDataBank(apps)
  const canEdit = canWork || banked
  const canDelete = canDeleteCandidate(store.me.role, banked)
  const readOnlyReason = workRefusal(store.me, cand, owner?.name)
  const canAssign = store.can('reassign')
  const ownerActive = !!cand.ownerId && !!store.user(cand.ownerId)?.active
  const profileDocuments = fullText?.id === id ? fullText.documents : cand.documents
  const resumeFile = newestFileVersions(profileDocuments.find(document => document.key === 'resume')?.versions ?? [])[0]

  // One filled button for the next thing that moves this candidate forward; the rest stay outlined.
  const primary: 'assign' | 'stage' | 'map' | null = !cand.ownerId && canAssign ? 'assign' : active ? 'stage' : !deployed ? 'map' : null
  const mapBlocker = readOnlyReason ?? mapToOrderBlocker(cand, ownerActive)
  const mapButton = !active && !deployed && (
    <span title={mapBlocker ?? undefined} className="inline-flex">
      <Button variant={primary === 'map' ? 'primary' : 'secondary'} icon={<Link2 />} disabled={!ownerActive || !canWork} onClick={() => setMapping(true)}>
        Match to an order
      </Button>
    </span>
  )
  const conversationId = whatsappConversation?.candidateId === cand.id ? whatsappConversation.conversationId : ''
  const photo = newestFileVersions(profileDocuments.find(document => document.key === 'photo')?.versions ?? [])[0]
  const pipelineLast = apps.length ? apps[apps.length - 1] : undefined
  const expiry = passportExpiryNotice(cand.passportExpiry)
  // The application the header's stage rail follows: the live one, else the most recent.
  const tracked = active ?? pipelineLast
  const trackedReached = tracked ? [...new Set(tracked.stages.filter(record => !record.reopenedReason).map(record => record.stage))] : undefined

  return (
    <div className="cp">
      <button type="button" className="cp-back" onClick={() => navigate('/data-bank')}><ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />Back to Data Bank</button>

      <header className="cp-head">
        <div className="cp-head-main">
          <div className="cp-id">
            <PersonAvatar name={cand.name} photoUrl={photo?.url} size={72} />
            <div className="cp-id-copy">
              <h1>{cand.name}</h1>
              {model.designation && <p className="cp-sub">{model.designation}</p>}
              <div className="cp-pills">
                {cand.status !== 'needs_review' && <StatusPill status={cand.status} />}
                {candidateReviewIssues(cand).filter(issue => issue.key !== 'phone').map(issue => <span key={issue.key} title={issue.action}><Badge tone="amber" variant="dot">{issue.label}</Badge></span>)}
                {expiry && <Badge tone={expiry.tone === 'expired' ? 'stamp' : 'amber'} variant="dot">{expiry.text}</Badge>}
              </div>
            </div>
          </div>
          <div className="cp-actions">
            <ApplicationFormButton candidateId={cand.id} orderId={tracked?.orderId} />
            <span title={canEdit ? undefined : readOnlyReason ?? undefined} className="inline-flex"><Button icon={<Pencil />} disabled={!canEdit} onClick={() => setEditing(true)}>Edit profile</Button></span>
            {conversationId && <Button icon={<MessageCircle />} onClick={() => navigate(conversationHref(conversationId))}>Open WhatsApp chat</Button>}
            {resumeFile && (
              <FileLink url={resumeFile.url} download title={`Download ${resumeFile.name}`} className="cp-linkbtn">
                <Download className="h-4 w-4" aria-hidden="true" />Download resume
              </FileLink>
            )}
            {primary !== 'map' && mapButton}
            {primary === 'assign' && <Button variant="primary" icon={<UserPlus />} onClick={() => setReassigning(true)}>Assign recruiter</Button>}
            {primary === 'stage' && active && <Button variant="primary" icon={<ListChecks />} onClick={() => setOpenApp(active.id)}>Open stage {active.currentStage}</Button>}
            {primary === 'map' && mapButton}
            {canDelete && <Button variant="dangerGhost" icon={<Trash2 />} onClick={() => setDeleting(true)}>Delete candidate</Button>}
          </div>
        </div>
        <ContactChips contacts={model.contacts} />
        <LeadOriginBadge candidateId={cand.id} />
        {tracked && (
          <div className="cp-track">
            <div className="cp-track-top">
              <span className="cp-track-order" title={store.orderLabel(tracked.orderId)}><b>{store.orderLabel(tracked.orderId)}</b></span>
              <StageCaption no={tracked.currentStage} status={tracked.status} />
            </div>
            <StageRail status={tracked.status} currentStage={tracked.currentStage} reached={trackedReached} numbered />
          </div>
        )}
      </header>

      {readOnlyReason && <p role="note" className="cp-readonly"><Lock className="h-4 w-4" aria-hidden="true" /><span>{canEdit ? sharedEditNote(readOnlyReason) : readOnlyReason}</span></p>}

      <div className="cp-tabs">
        <nav aria-label="Profile sections">
          <Tabs tabs={tabs.map((tab) => ({ key: tab.id, label: tab.label }))} active={activeTab} onChange={selectTab} />
        </nav>
      </div>

      <ProfileTabContext.Provider value={activeTab}><div ref={bodyRef} className="cp-grid">
        <CandidateSections cand={{ ...displayCandidate, resumeText: fullText?.id === id ? fullText.text : '' }} model={model} ocr={ocr} canViewFullIdNumbers={store.can('work_any_candidate')} />
        <TabGroup id="documents" label="Documents">
          <ProfileCard title="Documents" icon={<FileText size={17} />}>
            <div className="cp-docs">
              <DocumentList
                documents={profileDocuments}
                uploaderName={(userId) => store.user(userId)?.name || 'Former team member'}
                onExtract={canEdit ? async (attachmentIds) => {
                  await extractFormDocuments(cand.id, attachmentIds, { applicationId: active?.id })
                  try { await store.refresh({ keepCurrent: true }) }
                  catch { store.notify('Document reading started. Reload the page to see its progress.', 'warn') }
                } : undefined}
                onUpload={canEdit ? (slot) => {
                  if (slot.key === 'source_bundle') return undefined
                  const multi = slot.multiple
                  return async (file) => {
                    const stored = await api.upload('candidate', cand.id, slot.key, file, { deferExtraction: ['resume', 'passport', 'aadhaar', 'education_certificate'].includes(slot.key) })
                    // A scan that held several documents is filed in their own fields; the list is refreshed so every one of them shows.
                    const filed = stored.split?.message
                    try {
                      await store.refresh()
                      store.notify(filed || (multi ? `${file.name} added to ${slot.label.toLowerCase()}` : `${slot.label} uploaded`))
                    } catch {
                      store.notify(filed ? `${filed} Reload the page to see them.` : multi ? `${file.name} was uploaded. Reload the page to see it.` : `${slot.label} was uploaded. Reload the page to see the saved version.`, 'warn')
                    }
                  }
                } : undefined}
              />
              {(activeTab === 'profile-documents' || openedDocumentsFor === cand.id) && <>
                <EmailEvidenceHistory candidateId={cand.id} />
                <CandidateIntakeEvidence candidateId={cand.id} />
              </>}
            </div>
          </ProfileCard>
          {evidenceLoading && <p role="status" className="cp-note">Loading documents…</p>}
          {evidenceError && (
            <Panel>
              <p role="alert" className="text-[14px] text-stamp-700">We could not refresh the documents. {fullText?.id === id ? 'Showing what we loaded before.' : 'The profile is shown, but the details read from the documents are missing.'} {evidenceError}</p>
              <Button className="mt-3" onClick={() => setEvidenceRetry(value => value + 1)}>Try again</Button>
            </Panel>
          )}
        </TabGroup>
      </div></ProfileTabContext.Provider>

      {editing && <CandidateEditDialog candidate={cand} onClose={() => setEditing(false)} />}
      {deleting && <DeleteCandidateDialog open candidateId={cand.id} name={cand.name} onClose={() => setDeleting(false)}
        onDeleted={() => { navigate('/data-bank', { replace: true }) }} />}
      {mapping && <MapToOrderDialog open onClose={() => setMapping(false)} candidateId={cand.id} />}
      {reassigning && <ReassignCandidatesDialog candidateIds={[cand.id]} onClose={() => setReassigning(false)} description={cand.ownerId ? 'Change the recruiter responsible for this candidate and their open tasks.' : 'Choose a recruiter. Once assigned, the initial call task starts.'} />}
      <StageModal applicationId={openApp} open={!!openApp} onClose={() => setOpenApp(null)} />
    </div>
  )
}
