import {Form} from 'react-aria-components';
import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {useForm} from 'react-hook-form';
import {Button} from './app-button';
import {storageApi} from './storage-api';
import {storageKey,useStorageMutation} from './storage-queries';

type CacheLimits = { maxTotalGiB: number; maxFileGiB: number; minFreeGiB: number };

type CacheStats = {freeBytes:number|null; bytes:number; files:number; hits:number; misses:number; localBytes:number; filling:number};
function volume(bytes:number) {
  const unit = bytes >= 1024**3 ? 3 : bytes >= 1024**2 ? 2 : bytes >= 1024 ? 1 : 0;
  return (bytes/1024**unit).toLocaleString('ru-RU',{maximumFractionDigits:2})+' '+['Б','КиБ','МиБ','ГиБ'][unit];
}
export function CacheAdmin() {
  const stats = useQuery({
    queryKey: [...storageKey(), 'video-cache', 'stats'],
    queryFn: ({signal}) => storageApi<CacheStats>('/video-cache/stats', 'GET', undefined, signal),
    refetchInterval: 15000,
  });
  const s = stats.data;
  const total = s ? s.hits+s.misses : 0;
  const query = useQuery({
    queryKey: [...storageKey(), 'video-cache'],
    queryFn: ({signal}) => storageApi<CacheLimits>('/video-cache', 'GET', undefined, signal),
  });
  return <section className="settings-card cache-admin">
    <h2>Статистика кэша</h2>
    {query.error && <p role="alert">{query.error.message}</p>}
    {query.isPending && <p role="status">Загружаем настройки кэша…</p>}
    {stats.error && <p role="alert">Статистика кэша недоступна</p>}
    {s && query.data && <>
      <dl className="cache-stats">
        <div><dt>Занято в кэше</dt><dd>{volume(s.bytes)} из {query.data.maxTotalGiB} ГиБ</dd></div>
        <div><dt>Свободно на диске</dt><dd>{s.freeBytes == null ? 'Нет данных' : volume(s.freeBytes)}</dd></div>
        <div><dt>Файлов в кэше</dt><dd>{s.files}</dd></div>
        <div><dt>Фоновых загрузок</dt><dd>{s.filling}</dd></div>
        <div><dt>Попадания в кэш</dt><dd>{total ? (100*s.hits/total).toLocaleString('ru-RU',{maximumFractionDigits:1})+'%' : 'Нет запросов'}</dd></div>
        <div><dt>Отдано из кэша</dt><dd>{volume(s.localBytes)}</dd></div>
      </dl>
      <p className="field-note">Доля попаданий по блокам и объём данных из кэша считаются с запуска сервера. Статистика обновляется каждые 15 секунд.</p>
    </>}
    {query.data && <CacheLimitsForm limits={query.data}/>}
  </section>;
}

function CacheLimitsForm({limits}: {limits: CacheLimits}) {
  const form = useForm<CacheLimits>({defaultValues: limits});
  const mutation = useStorageMutation();
  const [saved, setSaved] = useState(false);
  return <Form
    onSubmit={form.handleSubmit(async values => {
      setSaved(false);
      try {
        await mutation.mutateAsync(() => storageApi('/video-cache', 'PUT', values));
        form.reset(values);
        setSaved(true);
      } catch { /* The mutation displays the error below. */ }
    })}>
    <h2>Общие ограничения</h2>
    <p className="field-note">Сейчас кэш используется для видео из «Материалов». Файлы больше любого из двух лимитов читаются напрямую. После начала просмотра видео загружается целиком в фоне. Чтобы отключить кэш, укажите 0 в лимите одного видео.</p>
    <div className="field">
      <label htmlFor="cache-total-limit">Общий объём кэша, ГиБ</label>
      <input id="cache-total-limit" type="number" min={1} max={1000000} step={1} required
        disabled={mutation.isPending} {...form.register('maxTotalGiB', {valueAsNumber:true})}/>
    </div>
    <div className="field">
      <label htmlFor="cache-file-limit">Максимальный размер одного файла, ГиБ</label>
      <input id="cache-file-limit" type="number" min={0} max={1000000} step={1} required
        disabled={mutation.isPending} {...form.register('maxFileGiB', {valueAsNumber:true})}/>
    </div>
    <div className="field">
      <label htmlFor="cache-free-limit">Минимум свободного места на диске, ГиБ</label>
      <input id="cache-free-limit" type="number" min={1} max={1000000} step={1} required
        disabled={mutation.isPending} {...form.register('minFreeGiB', {valueAsNumber:true})}/>
    </div>
    <p className="field-note">При нехватке места Beacon удаляет давно не просматривавшиеся копии, пока свободного места не станет на 5 ГиБ больше указанного минимума.</p>
    {mutation.error && <p role="alert">{mutation.error.message}</p>}
    {saved && !form.formState.isDirty && <p role="status">Настройки кэша сохранены</p>}
    <Button className="secondary-button" type="submit" disabled={mutation.isPending || !form.formState.isDirty}>
      Сохранить настройки кэша
    </Button>
  </Form>;
}
