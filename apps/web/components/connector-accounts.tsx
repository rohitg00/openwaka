"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight, LockKeyhole, Plus, Users } from "lucide-react";
import { toast } from "sonner";

import { ConnectorOAuthSettings } from "@/components/connector-oauth-settings";
import { PageLoadError } from "@/components/page-header";
import { PersonAvatar } from "@/components/person-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  authMarks,
  confirmOauthReturn,
  ConnectDialog,
  loadServiceAccounts,
  ServiceIcon,
  takeOauthReturn,
  type AccountRow,
  type ConnectionScope,
  type ServiceAccountsBody,
} from "@/components/connector-shared";
import { captureChatEvent } from "@/lib/analytics/client";
import { disconnectConnectorAccount, renameConnectorAccount, saveConnectorAccountScope } from "@/lib/api/real-client";
import { errorCopyKey } from "@/lib/error-copy";
import { useLocale } from "@/lib/i18n";
import { useDemo } from "@/lib/state";
import { visibleEmail } from "@/lib/utils";

const PANEL = "divide-y divide-border overflow-hidden rounded-xl border border-border bg-card";

/** Load accounts for a service and reload when revision changes. */
function useServiceAccounts(service: string) {
  const { organizationId } = useDemo();
  const { locale } = useLocale();
  const [body, setBody] = React.useState<ServiceAccountsBody | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [revision, setRevision] = React.useState(0);
  React.useEffect(() => {
    if (!organizationId) return;
    let cancelled = false;
    void loadServiceAccounts(organizationId, service).then((result) => {
      if (cancelled) return;
      setError(result.error);
      if (result.body) setBody(result.body);
    });
    return () => {
      cancelled = true;
    };
  }, [organizationId, service, revision, locale]);
  const reload = React.useCallback(() => setRevision((current) => current + 1), []);
  return { body, error, reload };
}

/** Confirm the full-page authorization attempt on return to this service page, then refresh the list. */
function useOauthReturn(service: string, name: string | null, reload: () => void) {
  const { t } = useLocale();
  const { organizationId } = useDemo();
  React.useEffect(() => {
    if (!organizationId || !name) return;
    const pending = takeOauthReturn();
    if (!pending || pending.service !== service) return;
    void confirmOauthReturn(organizationId, pending, name, t).then(reload);
  }, [name, organizationId, reload, service, t]);
}

function Breadcrumb({ items }: { items: { href: string; label: string }[] }) {
  const { t } = useLocale();
  return (
    <nav aria-label={t("skillsBreadcrumb")} className="flex min-w-0 items-center gap-1 text-[13px] text-muted-foreground">
      {items.map((item, index) => (
        <React.Fragment key={item.href}>
          {index > 0 ? <ChevronRight aria-hidden className="size-3.5 shrink-0" /> : null}
          <Link href={item.href} className="truncate hover:text-foreground hover:underline">
            {item.label}
          </Link>
        </React.Fragment>
      ))}
    </nav>
  );
}

function StatusBadge({ status }: { status: AccountRow["status"] }) {
  const { t } = useLocale();
  if (status === "active") return <Badge variant="success">{t("connectorAccountActive")}</Badge>;
  // A neutral in-progress badge, not Sign-in expired: that label invited a second sign-in, which failed the one in progress.
  if (status === "reconnecting") return <Badge variant="secondary">{t("connectorStatusReconnecting")}</Badge>;
  return <Badge variant="warning">{t("connectorStatusExpired")}</Badge>;
}

function formatDay(iso: string, locale: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : locale === "pt-BR" ? "pt-BR" : locale === "de" ? "de-DE" : "en", {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
  }).format(date);
}

function PageSkeleton() {
  return (
    <div aria-busy="true" className="space-y-8">
      <div className="flex items-center gap-4">
        <Skeleton className="size-12" />
        <div className="space-y-2">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-3.5 w-64" />
        </div>
      </div>
      <Skeleton className="h-40 w-full" />
    </div>
  );
}

type DialogState = { mode: "add" } | { mode: "reconnect"; account: AccountRow } | null;

/** List visible accounts by creation time at /connector/[service], with the scope on each row. */
export function ConnectorServiceView({ service }: { service: string }) {
  const { organizationId, canManageOrg } = useDemo();
  const { t, locale } = useLocale();
  const { body, error, reload } = useServiceAccounts(service);
  const [dialog, setDialog] = React.useState<DialogState>(null);
  const [tab, setTab] = React.useState("accounts");
  const [pendingConnect, setPendingConnect] = React.useState(false);
  React.useEffect(() => {
    if (pendingConnect && body?.service.modes.includes("oauth")) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Consume the pending click when the asynchronous service data arrives.
      setPendingConnect(false);
      setDialog({ mode: "add" });
    }
  }, [pendingConnect, body]);
  useOauthReturn(service, body?.service.displayName ?? null, reload);
  // Counted once the catalog confirms the service, so a mistyped address sends nothing.
  const known = Boolean(body);
  React.useEffect(() => {
    if (known) captureChatEvent({ event: "waka_connector_opened", connector: service });
  }, [known, service]);

  if (!body) {
    return (
      <div className="mx-auto w-full max-w-[896px] space-y-6">
        <Breadcrumb items={[{ href: "/connector", label: t("connectorTitle") }]} />
        {error ? <PageLoadError message={`${t("connectorLoadError")} ${t(errorCopyKey(error))}`} onRetry={reload} /> : <PageSkeleton />}
      </div>
    );
  }

  const card = body.service;
  const marks = authMarks(card);
  const connectable = marks.length > 0;

  return (
    <div className="mx-auto w-full max-w-[896px] space-y-8">
      <Breadcrumb items={[{ href: "/connector", label: t("connectorTitle") }]} />
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <ServiceIcon name={card.displayName} url={card.iconUrl} className="size-12" />
          <div className="min-w-0 space-y-1.5">
            <h1 className="text-[26px] leading-tight font-semibold tracking-[-0.01em] text-foreground">{card.displayName}</h1>
            {card.description ? <p className="max-w-2xl text-sm text-muted-foreground">{card.description}</p> : null}
            {marks.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {marks.map((mark) => (
                  <span key={mark} className="border border-border px-1.5 text-[11px] leading-[18px] text-muted-foreground">
                    {t(mark)}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
        {connectable && tab === "accounts" ? (
          <Button type="button" className="shrink-0" onClick={() => setDialog({ mode: "add" })}>
            <Plus />
            {t("connectorAddAccount")}
          </Button>
        ) : null}
      </div>

      {error ? <PageLoadError message={`${t("connectorLoadError")} ${t(errorCopyKey(error))}`} onRetry={reload} /> : null}
      {card.oauthSetup?.unavailable ? <PageLoadError message={t("connectorOAuthReadError")} onRetry={reload} /> : null}
      <Tabs value={tab} onValueChange={setTab}>
        {body.canManage && body.oauthSettings ? <TabsList aria-label={card.displayName} className="mb-6">
          <TabsTrigger value="accounts">{t("connectorAccountsTab")}</TabsTrigger>
          <TabsTrigger value="settings">{t("connectorConnectionSettings")}</TabsTrigger>
        </TabsList> : null}
        <TabsContent value="accounts" className="space-y-6">
          {card.modes.includes("setup_required") && card.oauthSetup?.configurable ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border border-border p-4">
              <p className="text-sm">{t(body.canManage ? "connectorOAuthNeedsSetup" : "connectorOAuthContactAdmin")}</p>
              {body.canManage ? <Button variant="outline" onClick={() => setTab("settings")}>{t("connectorConfigureOAuth")}</Button> : null}
            </div>
          ) : null}
      <section aria-labelledby="connector-accounts" className="space-y-3">
        <h2 id="connector-accounts" className="text-sm text-muted-foreground">
          {t("connectorAccountCount", { count: body.accounts.length })}
        </h2>
        {body.accounts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-5 py-8">
            <p className="text-sm text-muted-foreground">{t("connectorAccountsEmpty")}</p>
          </div>
        ) : (
          <ul className={`${PANEL} overflow-hidden rounded-xl`}>
            {body.accounts.map((account) => (
              <li key={account.id} className="relative flex items-center gap-3.5 px-5 py-4 hover:bg-accent/50">
                <div className="min-w-0 flex-1 space-y-2">
                  <Link
                    href={`/connector/${encodeURIComponent(service)}/${encodeURIComponent(account.id)}`}
                    className="block truncate text-sm font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline"
                  >
                    {account.label}
                  </Link>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-muted-foreground">
                    <span className="inline-flex min-w-0 items-center gap-2">
                      {account.addedBy ? <PersonAvatar id={account.addedBy.id} label={account.addedBy.name || visibleEmail(account.addedBy.email)} className="size-5 shrink-0 text-[10px]" /> : null}
                      <span className="truncate">{account.addedBy ? t("connectorAddedBy", { name: account.addedBy.name || visibleEmail(account.addedBy.email) }) : t("connectorAddedByUnknown")}</span>
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      {account.scope === "personal" ? <LockKeyhole aria-hidden className="size-3.5" /> : <Users aria-hidden className="size-3.5" />}
                      {t(account.scope === "personal" ? "scopePrivate" : "scopeTeam")}
                    </span>
                    <span>{formatDay(account.addedAt, locale)}</span>
                  </div>
                </div>
                {account.status === "active" ? (
                  <span role="img" aria-label={t("connectorAccountActive")} className="size-2 shrink-0 rounded-full bg-success-dot" />
                ) : <StatusBadge status={account.status} />}
                {/* Expired only: restarting an account being reconnected would fail the sign-in in progress. */}
                {account.status === "expired" && account.canManage && connectable ? (
                  <Button type="button" variant="outline" size="sm" className="relative z-10 shrink-0" onClick={() => setDialog({ mode: "reconnect", account })}>
                    {t("connectorReconnectAction")}
                  </Button>
                ) : null}
                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              </li>
            ))}
          </ul>
        )}
      </section>
        </TabsContent>
        {body.canManage && body.oauthSettings ? <TabsContent value="settings">
          <ConnectorOAuthSettings organizationId={organizationId} key={service} service={service} settings={body.oauthSettings} onRefresh={reload} onSaved={(connect) => {
            if (connect) { setTab("accounts"); setPendingConnect(true); }
            reload();
          }} />
        </TabsContent> : null}
      </Tabs>

      <ConnectDialog
        organizationId={organizationId}
        canManageOrg={canManageOrg}
        key={dialog ? (dialog.mode === "add" ? "add" : `reconnect:${dialog.account.id}`) : "closed"}
        card={dialog ? card : null}
        target={dialog?.mode === "reconnect" ? { connectionId: dialog.account.id, label: dialog.account.label, scope: dialog.account.scope } : null}
        takenNames={body.accounts.map((account) => account.label)}
        canManage={dialog?.mode === "reconnect" ? dialog.account.canManage : true}
        onClose={() => { setDialog(null); reload(); }}
        onDone={() => {
          setDialog(null);
          reload();
        }}
      />
    </div>
  );
}

/** Show account scope at /connector/[service]/[accountId]. Account managers can rename, reconnect or disconnect it. */
export function ConnectorAccountView({ service, accountId }: { service: string; accountId: string }) {
  const { t, locale } = useLocale();
  const { organizationId, canManageOrg } = useDemo();
  const router = useRouter();
  const { body, error, reload } = useServiceAccounts(service);
  const [tab, setTab] = React.useState<"access" | "settings">("access");
  const [labelDraft, setLabelDraft] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);
  const [disconnecting, setDisconnecting] = React.useState(false);
  const [reconnecting, setReconnecting] = React.useState(false);
  const [scopeDraft, setScopeDraft] = React.useState<ConnectionScope | null>(null);
  const [savingScope, setSavingScope] = React.useState(false);
  useOauthReturn(service, body?.service.displayName ?? null, reload);

  const crumbs = [
    { href: "/connector", label: t("connectorTitle") },
    { href: `/connector/${encodeURIComponent(service)}`, label: body?.service.displayName ?? service },
  ];
  if (!body) {
    return (
      <div className="mx-auto w-full max-w-[896px] space-y-6">
        <Breadcrumb items={crumbs} />
        {error ? <PageLoadError message={`${t("connectorLoadError")} ${t(errorCopyKey(error))}`} onRetry={reload} /> : <PageSkeleton />}
      </div>
    );
  }
  const account = body.accounts.find((row) => row.id === accountId) ?? null;
  if (!account) {
    return (
      <div className="mx-auto w-full max-w-[896px] space-y-6">
        <Breadcrumb items={crumbs} />
        <p className="text-sm text-muted-foreground">{t("connectorAccountNotFound")}</p>
      </div>
    );
  }

  const card = body.service;
  const canManage = account.canManage;
  const connectable = authMarks(card).length > 0;
  const scopeValue = scopeDraft ?? account.scope;
  const scopeChanged = scopeValue !== account.scope;
  const canChangeScope = canManage && body.canManage;
  const saveScope = async () => {
    if (!organizationId || !canChangeScope || !scopeChanged || savingScope) return;
    setSavingScope(true);
    const res = await saveConnectorAccountScope(organizationId, service, account.id, scopeValue, account.scope);
    setSavingScope(false);
    if (res.status !== 200) {
      toast.error(t("connectorErrorSave"), { description: t(errorCopyKey(typeof res.body?.error === "string" ? res.body.error : { status: res.status })) });
      reload();
      return;
    }
    toast.success(t("connectorToastSaved"));
    reload();
  };
  const labelValue = labelDraft ?? account.label;
  const labelChanged = labelValue.trim() !== account.label && labelValue.trim().length > 0;

  const saveLabel = async () => {
    if (!organizationId || !canManage || !labelChanged) return;
    setSaving(true);
    const res = await renameConnectorAccount(organizationId, service, account.id, labelValue.trim());
    setSaving(false);
    if (res.status !== 200) {
      toast.error(t("connectorErrorSave"), {
        description: t(errorCopyKey(typeof res.body?.error === "string" ? res.body.error : { status: res.status })),
      });
      return;
    }
    toast.success(t("connectorToastSaved"));
    setLabelDraft(null);
    reload();
  };

  const disconnect = async () => {
    if (!organizationId || !canManage) return;
    setDisconnecting(true);
    const res = await disconnectConnectorAccount(organizationId, service, account.id);
    setDisconnecting(false);
    if (res.status !== 200) {
      toast.error(t("connectorErrorDisconnect", { name: account.label }), {
        description: t(errorCopyKey(typeof res.body?.error === "string" ? res.body.error : { status: res.status })),
      });
      return;
    }
    toast.success(t("connectorToastDisconnected", { name: account.label }));
    router.push(`/connector/${encodeURIComponent(service)}`);
  };

  const row = (label: string, value: React.ReactNode) => (
    <div className="flex flex-col gap-1.5 px-5 py-3.5 sm:flex-row sm:items-center sm:gap-6">
      <dt className="text-sm text-muted-foreground sm:w-40 sm:shrink-0">{label}</dt>
      <dd className="min-w-0 flex-1 text-sm text-foreground">{value}</dd>
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-[896px] space-y-8">
      <Breadcrumb items={crumbs} />
      <div className="flex min-w-0 items-center gap-4">
        <ServiceIcon name={card.displayName} url={card.iconUrl} className="size-12" />
        <div className="min-w-0 space-y-1">
          <div className="flex min-w-0 items-center gap-2.5">
            <h1 className="truncate text-[26px] leading-tight font-semibold tracking-[-0.01em] text-foreground">{account.label}</h1>
            <StatusBadge status={account.status} />
          </div>
          <p className="text-sm text-muted-foreground">{card.displayName}</p>
        </div>
      </div>

      <Tabs value={tab} onValueChange={(value) => setTab(value === "settings" ? "settings" : "access")} className="gap-6">
        <TabsList>
          <TabsTrigger value="access">{t("connectorTabAccess")}</TabsTrigger>
          <TabsTrigger value="settings">{t("connectorTabSettings")}</TabsTrigger>
        </TabsList>

        <TabsContent value="access" className="space-y-6">
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void saveScope(); }}>
            <fieldset disabled={!canChangeScope || savingScope} className="space-y-3">
              <legend className="mb-3 text-sm font-medium">{t("connectorAccessWho")}</legend>
              {(["personal", "team"] as const).map((scope) => (
                <label key={scope} className="flex cursor-pointer items-center gap-3 rounded-xl border border-border p-4 has-checked:bg-accent/50 has-disabled:cursor-default">
                  {scope === "personal" ? <LockKeyhole aria-hidden className="size-5 shrink-0 text-muted-foreground" /> : <Users aria-hidden className="size-5 shrink-0 text-muted-foreground" />}
                  <span className="min-w-0 flex-1 space-y-1">
                    <span className="block text-sm font-medium">{t(scope === "personal" ? "scopePrivate" : "scopeTeam")}</span>
                    <span className="block text-[13px] text-muted-foreground">{t(scope === "personal" ? "connectorScopePersonalHint" : "connectorScopeTeamHint")}</span>
                  </span>
                  <input type="radio" name="account-scope" value={scope} checked={scopeValue === scope} onChange={() => setScopeDraft(scope)} className="size-4 shrink-0 accent-primary" />
                </label>
              ))}
            </fieldset>
            {canChangeScope ? <div className="flex items-center gap-3">
              <Button type="submit" disabled={savingScope || !scopeChanged}>{t("connectorSaveCredential")}</Button>
              {scopeChanged ? <>
                <Button type="button" variant="ghost" disabled={savingScope} onClick={() => setScopeDraft(null)}>{t("cancel")}</Button>
                <p className="text-[13px] text-muted-foreground">{t(scopeValue === "team" ? "connectorScopeSaveTeam" : "connectorScopeSavePersonal")}</p>
              </> : null}
            </div> : null}
          </form>
          <dl className={PANEL}>
            {row(
              t("connectorAccessAddedBy"),
              account.addedBy ? (
                <span className="flex min-w-0 items-center gap-2.5">
                  <PersonAvatar
                    id={account.addedBy.id}
                    label={account.addedBy.name || visibleEmail(account.addedBy.email)}
                    className="size-7 text-xs"
                  />
                  <span className="min-w-0 truncate font-medium">{account.addedBy.name || visibleEmail(account.addedBy.email)}</span>
                </span>
              ) : (
                <span className="text-muted-foreground">{t("connectorAddedByUnknown")}</span>
              ),
            )}
            {row(t("connectorAccessAddedAt"), formatDay(account.addedAt, locale))}
            {row(t("connectorAccessStatus"), <StatusBadge status={account.status} />)}
          </dl>
        </TabsContent>

        <TabsContent value="settings" className="space-y-3">
          {!canManage ? <p className="text-[13px] text-muted-foreground">{t("connectorMemberHint")}</p> : null}
          <div className={PANEL}>
            <SettingRow label={t("connectorAccountName")} labelFor="connector-account-name" hint={t("connectorAccountNameHint")}>
              <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveLabel();
                }}
              >
                <Input
                  id="connector-account-name"
                  value={labelValue}
                  maxLength={40}
                  autoComplete="off"
                  disabled={!canManage || saving}
                  onChange={(event) => setLabelDraft(event.target.value)}
                />
                <Button type="submit" variant="outline" disabled={!canManage || saving || !labelChanged}>
                  {t("connectorSaveCredential")}
                </Button>
              </form>
            </SettingRow>
            {connectable ? (
              <SettingRow label={t("connectorReconnectAction")} hint={t("connectorReconnectHint")}>
                <Button type="button" variant="outline" disabled={!canManage} onClick={() => setReconnecting(true)}>
                  {t("connectorReconnectAction")}
                </Button>
              </SettingRow>
            ) : null}
            <SettingRow label={t("connectorDisconnectBtn")} hint={confirming ? t("connectorDisconnectAccountConfirm") : t("connectorDisconnectAccountHint")}>
              {confirming ? (
                <div role="status" className="flex gap-2">
                  <Button type="button" variant="outline" disabled={disconnecting} onClick={() => setConfirming(false)}>
                    {t("cancel")}
                  </Button>
                  <Button type="button" variant="destructive" disabled={!canManage || disconnecting} autoFocus onClick={() => void disconnect()}>
                    {t("connectorDisconnectConfirmBtn")}
                  </Button>
                </div>
              ) : (
                <Button type="button" variant="destructive" disabled={!canManage} onClick={() => setConfirming(true)}>
                  {t("connectorDisconnectBtn")}
                </Button>
              )}
            </SettingRow>
          </div>
        </TabsContent>
      </Tabs>

      <ConnectDialog
        organizationId={organizationId}
        canManageOrg={canManageOrg}
        key={reconnecting ? `reconnect:${account.id}` : "closed"}
        card={reconnecting ? card : null}
        target={{ connectionId: account.id, label: account.label, scope: account.scope }}
        canManage={canManage}
        onClose={() => { setReconnecting(false); reload(); }}
        onDone={() => {
          setReconnecting(false);
          reload();
        }}
      />
    </div>
  );
}

/** Settings row with a label and muted description on the left and a 300px control on the right. Stack on narrow screens. */
function SettingRow({
  label,
  labelFor,
  hint,
  children,
}: {
  label: string;
  labelFor?: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5 px-5 py-3 sm:min-h-16 sm:flex-row sm:items-center sm:gap-6">
      <div className="min-w-0 flex-1 space-y-[3px]">
        {labelFor ? (
          <label htmlFor={labelFor} className="block text-sm font-medium text-foreground">
            {label}
          </label>
        ) : (
          <span className="block text-sm font-medium text-foreground">{label}</span>
        )}
        {hint ? <p className="text-[13px] text-muted-foreground">{hint}</p> : null}
      </div>
      <div className="w-full min-w-0 sm:w-[300px] sm:shrink-0">{children}</div>
    </div>
  );
}
