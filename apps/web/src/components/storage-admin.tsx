import { profileFetch } from "../lib/system-profile";
import {Form} from 'react-aria-components';
import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {useForm} from 'react-hook-form';
import {Folder} from 'lucide-react';
import {Button} from './app-button';
import {storageApi,fileLabel,type Space} from './storage-api';
import {storageKey,useStorageSpaces,useStorageListing,useStorageMutation} from './storage-queries';
type Grant={id:string;group_name:string;access:string;node_id:string|null;node_name?:string|null};
export function StorageAdmin(){
 const query=useStorageSpaces(),spaces=query.data?.filter(s=>!s.owner_id)??[];
 const [chosen,setChosen]=useState(''),space=spaces.find(s=>s.id===chosen)??spaces[0];
 return <div className="settings-card storage-admin"><h2>Настройки хранилищ</h2><p>Права доступа групп к хранилищам и папкам. Права наследуются вложенными папками.</p>{query.error&&<p role="alert">{query.error.message}</p>}{query.isPending?<p role="status">Загружаем хранилища…</p>:space?<><div className="field"><label htmlFor="storage-admin-space">Хранилище</label><select id="storage-admin-space" value={space.id} onChange={e=>setChosen(e.target.value)}>{spaces.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></div><StorageLabelSettings key={space.id} space={space}/><StoragePermissions key={space.id} spaceId={space.id}/></>:!query.error&&<p>Общие хранилища не настроены.</p>}<p className="field-note">Персональные хранилища принадлежат пользователям. Доступ к разделу хранилищ пока открыт только администраторам.</p><VideoCacheSettings/></div>;
}
type CacheLimits = { maxFileGiB: number; minFreeGiB: number };

function VideoCacheSettings() {
  const query = useQuery({
    queryKey: [...storageKey(), 'video-cache'],
    queryFn: ({signal}) => storageApi<CacheLimits>('/video-cache', 'GET', undefined, signal),
  });
  return <section>
    <h3>Кэш видео в Материалах</h3>
    {query.error && <p role="alert">{query.error.message}</p>}
    {query.isPending && <p role="status">Загружаем настройки кэша…</p>}
    {query.data && <CacheLimitsForm limits={query.data}/>}
  </section>;
}

function CacheLimitsForm({limits}: {limits: CacheLimits}) {
  const form = useForm<CacheLimits>({defaultValues: limits});
  const mutation = useStorageMutation();
  const [saved, setSaved] = useState(false);
  return <Form className="storage-admin-label"
    onSubmit={form.handleSubmit(async values => {
      setSaved(false);
      try {
        await mutation.mutateAsync(() => storageApi('/video-cache', 'PUT', values));
        form.reset(values);
        setSaved(true);
      } catch { /* The mutation displays the error below. */ }
    })}>
    <p className="field-note">Общие настройки для видео с SSHFS. Большие файлы воспроизводятся напрямую. Укажите 0, чтобы отключить кэширование.</p>
    <div className="field">
      <label htmlFor="cache-file-limit">Максимальный размер одного видео, ГиБ</label>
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

function StoragePermissions({spaceId}:{spaceId:string}){
 const [parentId,setParentId]=useState<string|null>(null),[notice,setNotice]=useState('');
 const listing=useStorageListing(spaceId,parentId),mutation=useStorageMutation();
 const grants=useQuery({queryKey:[...storageKey(),'grants',spaceId],queryFn:({signal})=>storageApi<Grant[]>(`/grants?spaceId=${spaceId}`,'GET',undefined,signal)});
 const groups=useQuery({queryKey:[...storageKey(),'groups'],queryFn:async({signal})=>{const r=await profileFetch('/api/v1/admin/groups',{signal});if(!r.ok)throw Error('Не удалось загрузить группы');return r.json() as Promise<{id:string;name:string}[]>;}});
 const form=useForm({defaultValues:{groupId:'',access:'read'}}),selectedGroup=form.watch('groupId')||groups.data?.[0]?.id||'';
 const error=listing.error||grants.error||groups.error||mutation.error;
 async function change(run:()=>Promise<unknown>){setNotice('');try{await mutation.mutateAsync(run);setNotice('Права доступа обновлены');}catch{/* Error is rendered from the mutation. */}}
 const folders=listing.nodes.filter(n=>n.directory&&n.state==='ready');
 return <><h3>Права доступа</h3><div className="storage-admin-scope"><span>Выбранная область:</span><nav className="inline-actions" aria-label="Область прав доступа"><Button type="button" className="secondary-button storage-admin-button" disabled={mutation.isPending} onClick={()=>setParentId(null)}>Всё хранилище</Button>{listing.breadcrumbs.map(p=><Button type="button" className="secondary-button storage-admin-button" disabled={mutation.isPending} key={p.id} onClick={()=>setParentId(p.id)}>{p.name}</Button>)}</nav>{listing.isPending?<p role="status">Загружаем папки…</p>:<div className="inline-actions">{folders.map(f=><Button type="button" className="secondary-button storage-admin-button" disabled={mutation.isPending} key={f.id} onClick={()=>setParentId(f.id)}><Folder size={16}/>{fileLabel(f)}</Button>)}{listing.hasNextPage&&<Button type="button" className="secondary-button storage-admin-button" disabled={listing.isFetchingNextPage} onClick={()=>void listing.fetchNextPage()}>Ещё папки</Button>}</div>}</div>{error&&<p role="alert">{error.message}</p>}{notice&&<p role="status">{notice}</p>}<div className="storage-admin-grants">{grants.data?.map(g=><div key={g.id}><span><strong>{g.group_name}</strong><br/>{g.access==='write'?'Редактирование':'Чтение'} · {g.node_id?`Папка: ${g.node_name??'недоступна'}`:'Всё хранилище'}</span><Button type="button" className="secondary-button storage-admin-button" disabled={mutation.isPending} aria-label={`Убрать доступ: ${g.group_name}, ${g.node_id?g.node_name??'папка':'всё хранилище'}`} onClick={()=>void change(()=>storageApi(`/grants/${g.id}`,'DELETE'))}>Убрать</Button></div>)}</div>{!grants.isPending&&!grants.data?.length&&<p>Дополнительные права групп не назначены.</p>}<Form onSubmit={form.handleSubmit(value=>change(()=>storageApi('/grants','POST',{spaceId,nodeId:parentId,groupId:selectedGroup,access:value.access})))}><div className="field"><label htmlFor="storage-admin-group">Группа</label><select {...form.register('groupId')} id="storage-admin-group" value={selectedGroup} disabled={mutation.isPending}>{groups.data?.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}</select></div><div className="field"><label htmlFor="storage-admin-permission">Доступ</label><select {...form.register('access')} id="storage-admin-permission" disabled={mutation.isPending}><option value="read">Чтение</option><option value="write">Редактирование</option></select></div><Button className="primary-button" type="submit" disabled={mutation.isPending||listing.isPending||grants.isPending||groups.isPending||!selectedGroup}>Добавить доступ к {parentId?'этой папке':'хранилищу'}</Button></Form>{!groups.isPending&&!groups.data?.length&&<p>Создайте группу пользователей в администрировании.</p>}</>;
}
function StorageLabelSettings({space}:{space:Space}){
 const form=useForm({defaultValues:{label:space.personal_folder_label??'Пользователи'}}),mutation=useStorageMutation(),[notice,setNotice]=useState('');
 return <Form onSubmit={form.handleSubmit(async({label})=>{setNotice('');try{await mutation.mutateAsync(()=>storageApi(`/spaces/${space.id}`,'PATCH',{personalFolderLabel:label.trim()}));setNotice('Название сохранено');}catch{/* Error is rendered below. */}})} className="storage-admin-label"><div className="field"><label htmlFor="storage-personal-label">Название папки пользователей</label><input {...form.register('label',{required:true,maxLength:80,validate:value=>!!value.trim(),onChange:()=>setNotice('')})} id="storage-personal-label" maxLength={80} disabled={mutation.isPending}/></div><p className="field-note">Отображаемая подпись папки персональных хранилищ. Имя папки на диске не меняется.</p>{mutation.error&&<p role="alert">{mutation.error.message}</p>}{notice&&<p role="status">{notice}</p>}<Button className="secondary-button" type="submit" disabled={mutation.isPending||!form.watch('label').trim()}>Сохранить название</Button></Form>;
}
