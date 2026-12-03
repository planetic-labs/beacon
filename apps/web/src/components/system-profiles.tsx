import { useEffect, useState } from "react";
import { Form } from "react-aria-components";
import { Button } from "./app-button";
import { api, Field } from "./ui";

type Person = { id: string; name: string };
type Profile = Person & { operators: Person[] };
const endpoint = "admin/system-profiles";

export function SystemProfiles({ users, notify }: {
  users: (Person & { banned?: boolean })[];
  notify: (error: unknown) => void;
}) {
  const [profiles, setProfiles] = useState<Profile[]>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);

  async function load() {
    setProfiles(await api<Profile[]>(endpoint));
    setLoadError(false);
  }

  useEffect(() => {
    let active = true;
    void api<Profile[]>(endpoint).then(result => {
      if (active) setProfiles(result);
    }).catch(() => {
      if (active) setLoadError(true);
    });
    return () => { active = false; };
  }, []);

  async function change(path: string, method: "POST" | "DELETE", form?: HTMLFormElement, data?: object) {
    setBusy(true);
    try {
      await api(path, method, data);
      form?.reset();
      await load();
    } catch (error) {
      notify(error);
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <div role="alert">
    Не удалось загрузить системные профили.{" "}
    <Button type="button" className="secondary-button" onClick={() => void load().catch(notify)}>
      Повторить
    </Button>
  </div>;
  if (!profiles) return <p role="status">Загружаем системные профили…</p>;

  const systemIds = new Set(profiles.map(profile => profile.id));
  return <>
    <div className="settings-card">
      <Form className="admin-form" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        void change(endpoint, "POST", form, {
          firstName: data.get("firstName"),
          lastName: data.get("lastName"),
        });
      }}>
        <Field label="Имя"><input name="firstName" required maxLength={80}/></Field>
        <Field label="Фамилия"><input name="lastName" required maxLength={80}/></Field>
        <Button className="primary-button" disabled={busy}>Создать профиль</Button>
      </Form>
    </div>
    {profiles.map(profile => {
      const assigned = new Set(profile.operators.map(operator => operator.id));
      const available = users.filter(person => !person.banned && !systemIds.has(person.id) && !assigned.has(person.id));
      const operatorsPath = endpoint + "/" + profile.id + "/operators";
      return <section className="settings-card" key={profile.id}>
        <h2>{profile.name}</h2>
        {profile.operators.length ? <ul>
          {profile.operators.map(operator => <li key={operator.id}>
            {operator.name}{" "}
            <Button type="button" className="secondary-button" disabled={busy}
              aria-label={`Отозвать доступ у ${operator.name}`}
              onClick={() => void change(operatorsPath + "/" + operator.id, "DELETE")}>
              Отозвать доступ
            </Button>
          </li>)}
        </ul> : <p>Операторы ещё не назначены.</p>}
        {available.length > 0 && <Form className="admin-form" onSubmit={event => {
          event.preventDefault();
          const form = event.currentTarget;
          const operator = new FormData(form).get("operator");
          if (typeof operator === "string" && operator)
            void change(operatorsPath + "/" + operator, "POST", form, {});
        }}>
          <Field label="Оператор">
            <select name="operator" defaultValue="" required>
              <option value="" disabled>Выберите пользователя</option>
              {available.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
          </Field>
          <Button className="secondary-button" disabled={busy}>Назначить</Button>
        </Form>}
      </section>;
    })}
  </>;
}
