import { Link } from "@tanstack/react-router";
import { Form } from "react-aria-components";
import { useEffect, useState } from "react";
import { Button } from "./app-button";
import { api, Field } from "./ui";

const registrationDocuments = [
  { id: "data-consent", title: "Согласие на обработку персональных данных", action: "Даю согласие на обработку персональных данных", link: "Читать согласие" },
  { id: "terms", title: "Условия использования Beacon", action: "Принимаю условия использования Beacon", link: "Читать условия" },
  { id: "privacy", title: "Политика обработки персональных данных", action: "Подтверждаю ознакомление с политикой обработки персональных данных", link: "Читать политику" },
] as const;

export function RegistrationDocument({ id }: { id: string }) {
  const document = registrationDocuments.find(item => item.id === id);
  return <main className="auth-shell"><article className="auth-card">
    <h1>{document?.title ?? "Документ не найден"}</h1>
    {document && <p>Образец</p>}
  </article></main>;
}

async function inviteRequest(id: string, body?: object, signal?: AbortSignal) {
  const response = await fetch(`/api/invites/${encodeURIComponent(id)}`, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? "Не удалось открыть приглашение");
  return result as { signedIn?: boolean };
}

export function InviteRegistration({ id }: { id: string }) {
  const [available, setAvailable] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<"email" | "code" | "complete">("email");
  const [challenge] = useState(() => crypto.randomUUID());
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [consents, setConsents] = useState([false, false, false]);
  useEffect(() => {
    const controller = new AbortController();
    void inviteRequest(id, undefined, controller.signal).then(() => setAvailable(true))
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [id]);
  useEffect(() => {
    if (step !== "code" || now >= resendAt) return;
    const timer = setTimeout(() => setNow(Date.now()), 1000);
    return () => clearTimeout(timer);
  }, [step, now, resendAt]);
  const remaining = Math.max(0, Math.ceil((resendAt-now)/1000));

  async function send() {
    setBusy(true);
    setError("");
    try {
      await inviteRequest(id,{action:"send",email,challenge,consents});
      setStep("code");
      setNow(Date.now());
      setResendAt(Date.now()+30000);
    } catch (error) {
      setError((error as Error).message);
    } finally { setBusy(false); }
  }

  return <main className="auth-shell"><section className="auth-card invite-card">
    <h1>{step === "code" ? "Подтвердите email" : "Регистрация в Beacon"}</h1>
    {error && <p role="alert">{error}</p>}
    {!available && !error && <p role="status">Проверяем приглашение…</p>}
    {available && step === "email" && <Form className="invite-form" onSubmit={event => {
      event.preventDefault();
      void send();
    }}>
      <Field label="Email">
        <input type="email" autoComplete="email" required maxLength={254} value={email}
          onChange={event => setEmail(event.currentTarget.value)} />
      </Field>
      <fieldset className="invite-consents">
        <legend>Документы регистрации</legend>
        <div className="invite-document-list">{registrationDocuments.map((document, index) => {
          const checkboxId = `invite-accept-${document.id}`;
          return <div className="invite-consent" key={document.id}>
            <input id={checkboxId} type="checkbox" required checked={consents[index]} onChange={event => {
              const checked = event.currentTarget.checked;
              setConsents(items => items.map((item, i) => i === index ? checked : item));
            }} />
            <div>
              <label htmlFor={checkboxId}>{document.action}</label>
              <Link to="/legal/$documentId" params={{documentId:document.id}}
                target="_blank" rel="noopener noreferrer">{document.link}</Link>
            </div>
          </div>;
        })}</div>
      </fieldset>
      <Button type="submit" className="primary-button" disabled={busy}>Получить код</Button>
    </Form>}
    {available && step === "code" && <Form className="invite-form" onSubmit={async event => {
      event.preventDefault();
      const otp = new FormData(event.currentTarget).get("otp");
      setBusy(true);
      setError("");
      try {
        const result = await inviteRequest(id,{action:"verify",challenge,otp});
        if (result.signedIn) window.location.replace("/");
        else setStep("complete");
      } catch (error) {
        setError((error as Error).message);
      } finally { setBusy(false); }
    }}>
      <p>Код отправлен на <strong>{email}</strong>.</p>
      <Field label="Код из письма">
        <input name="otp" required inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} />
      </Field>
      <Button type="submit" className="primary-button" disabled={busy}>Подтвердить email</Button>
      <Button type="button" className="text-button" disabled={busy} onClick={() => {
        setError("");
        setStep("email");
      }}>Изменить email</Button>
      <Button type="button" className="text-button" disabled={busy || remaining > 0} onClick={() => void send()}>
        {remaining ? `Отправить снова через ${remaining} с` : "Отправить код ещё раз"}
      </Button>
    </Form>}
    {step === "complete" && <p role="status">Email подтверждён, аккаунт создан.</p>}
    <Link className="invite-sign-in" to="/">Перейти ко входу</Link>
  </section></main>;
}

type Invite = { id: string; expires_at: string; revoked_at: string | null; use_limit: number | null; used: number };
type InviteAdminData = {
  groups: { id: string; name: string }[];
  settings: { default_group_id: string; manager_group_id: string | null } | null;
  invites: Invite[];
};
const adminPath = "admin/invites";

export function InviteAdmin({ admin, notify }: { admin: boolean; notify: (error: unknown) => void }) {
  const [data, setData] = useState<InviteAdminData>();
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [unlimited, setUnlimited] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [newInvite, setNewInvite] = useState("");

  async function load() {
    const result = await api<InviteAdminData>(adminPath);
    setData(result);
    setLoadError(false);
  }
  useEffect(() => {
    let active = true;
    void api<InviteAdminData>(adminPath).then(value => {
      if (active) setData(value);
    }).catch(() => { if (active) setLoadError(true); });
    return () => { active = false; };
  }, []);
  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    try { await action(); await load(); }
    catch (error) { notify(error); }
    finally { setBusy(false); }
  }

  const link = (id: string) => new URL(`/invite/${id}`, location.origin).href;
  if (loadError) return <p role="alert">Не удалось загрузить приглашения.{" "}
    <Button onClick={() => void load().catch(notify)}>Повторить</Button></p>;
  if (!data) return <p role="status">Загружаем приглашения…</p>;
  return <>
    {admin && <Form className="settings-card admin-form" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void change(() => api(`${adminPath}/settings`, "PATCH", {
        defaultGroupId: form.get("defaultGroupId"), managerGroupId: form.get("managerGroupId") || null,
      }));
    }}>
      <Field label="Группа по умолчанию">
        <select name="defaultGroupId" required defaultValue={data.settings?.default_group_id ?? ""}>
          <option value="">Выберите группу</option>
          {data.groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>
      </Field>
      <Field label="Кто может управлять приглашениями">
        <select name="managerGroupId" defaultValue={data.settings?.manager_group_id ?? ""}>
          <option value="">Только администраторы</option>
          {data.groups.map(group => <option key={group.id} value={group.id}>{group.name} и администраторы</option>)}
        </select>
      </Field>
      <Button type="submit" className="secondary-button" disabled={busy}>Сохранить настройки</Button>
    </Form>}
    <Form className="settings-card admin-form" onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void change(async () => {
        const invite = await api<Invite>(adminPath, "POST", {
          minutes:Number(form.get("duration"))*Number(form.get("unit")),
          limit:unlimited ? null : Number(form.get("limit")),
        });
        setNewInvite(invite.id);
      });
    }}>
      <h2>Новое приглашение</h2>
      {!data.settings && <p>Сначала выберите группу по умолчанию.</p>}
      <Field label="Срок действия">
        <input name="duration" type="number" defaultValue={10} min={1} max={525600} required />
      </Field>
      <Field label="Единица времени">
        <select name="unit"><option value="1">Минуты</option><option value="60">Часы</option><option value="1440">Дни</option></select>
      </Field>
      <label className="person-select"><input type="checkbox" checked={unlimited}
        onChange={event => setUnlimited(event.currentTarget.checked)} /> Без лимита регистраций</label>
      {!unlimited && <Field label="Лимит регистраций">
        <input name="limit" type="number" defaultValue={1} min={1} max={100000} required />
      </Field>}
      <Button type="submit" className="primary-button" disabled={busy || !data.settings}>Создать ссылку</Button>
      {newInvite && <Field label="Ссылка на приглашение"><input readOnly value={link(newInvite)}
        onFocus={event => event.currentTarget.select()} /></Field>}
    </Form>
    <div className="settings-card">
      <h2>Приглашения</h2>
      {copyStatus && <p role="status">{copyStatus}</p>}
      {!data.invites.length && <p>Приглашений пока нет.</p>}
      {data.invites.map(invite => {
        const expired = +new Date(invite.expires_at) <= Date.now();
        const exhausted = invite.use_limit !== null && invite.used >= invite.use_limit;
        const active = !invite.revoked_at && !expired && !exhausted;
        return <div key={invite.id} className="invite-row">
          <p>{invite.revoked_at ? "Отозвано" : expired ? "Истекло" : exhausted ? "Мест нет" : "Активно"}
            {" · "}{invite.used} / {invite.use_limit ?? "∞"} регистраций</p>
          <p className="field-note">До {new Date(invite.expires_at).toLocaleString("ru-RU")}</p>
          {active && <div className="inline-actions">
            <Button className="secondary-button" onClick={() => void navigator.clipboard.writeText(link(invite.id))
              .then(() => setCopyStatus("Ссылка скопирована")).catch(() => setNewInvite(invite.id))}>Копировать ссылку</Button>
            <Button className="text-button" disabled={busy} onClick={() => void change(
              () => api(`${adminPath}/${invite.id}`, "DELETE"),
            )}>Отозвать</Button>
          </div>}
        </div>;
      })}
    </div>
  </>;
}
