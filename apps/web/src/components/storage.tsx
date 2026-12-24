import { profileContentUrl, profileFetch } from "../lib/system-profile";
import { ActionMenu } from "./action-menu";
import { Form } from "react-aria-components";
import { OverlayDialog } from "./ui";
import { Button } from "./app-button";
import { useEffect, useRef, useState, type ReactNode, type DragEvent } from "react";
import { Clock3, Folder, FolderPlus, HardDrive, Menu, Search, Star, Trash2, Upload, X, MoreHorizontal, ChevronRight, Pause, Play, Download, RefreshCw, ChevronDown, CheckCheck } from "lucide-react";
import { storageApi, fileLabel, uploadFile, StorageError, type Space, type FileNode, type Transfer } from "./storage-api";
import "../storage.css";
import { StorageFileIcon } from "./storage-file-icon";
import {useQueryClient,useQuery} from '@tanstack/react-query';
import {useForm} from 'react-hook-form';
import {useStorageSpaces,useStorageListing,useStorageMutation,useStorageNode,useStorageTransferStatus,storageKey} from './storage-queries';
import {StorageCardEditor,FolderPlaylist,StorageCardPreview} from './storage-card';
import {StoragePlaylists} from './storage-playlists';
import {useSearch,useNavigate} from '@tanstack/react-router';
const storageDragType='application/x-beacon-storage-node';
const sections=[{id:'all',title:'Все файлы',icon:Folder},{id:'recent',title:'Недавние',icon:Clock3},{id:'favorites',title:'Избранное',icon:Star},{id:'trash',title:'Корзина',icon:Trash2}] as const;
function size(value:number){return capacity(value); }
function capacity(value:number){const units=['Б','КБ','МБ','ГБ','ТБ','ПБ'];const index=Math.max(0,Math.min(units.length-1,Math.floor(Math.log2(Math.max(1,value))/10)));return `${new Intl.NumberFormat('ru-RU',{maximumFractionDigits:1}).format(value/1024**index)} ${units[index]}`;}
function diskUsage(s:Space){const known=s.online!==false&&s.free!=null&&s.total!=null&&s.total>0;return{label:s.online===false?'Хранилище недоступно':known?`Свободно ${capacity(s.free!)} из ${capacity(s.total!)}`:'Нет данных об объёме',percent:known?Math.max(0,Math.min(100,Math.round((1-s.free!/s.total!)*100))):null};}
export function Storage(){
  const [fileAction,setFileAction]=useState<{node:FileNode;kind:string}|null>(null);
  const [cardEditor,setCardEditor]=useState<FileNode|null>(null),[folderPlaylist,setFolderPlaylist]=useState<FileNode|null>(null);
  const routeSearch=useSearch({strict:false}),navigate=useNavigate(),requestedFile=typeof routeSearch.file==='string'&&/^[0-9a-f-]{36}$/i.test(routeSearch.file)?routeSearch.file:'';
  const routeNode=useStorageNode(requestedFile,!!requestedFile),openedFile=useRef('');
  const client=useQueryClient(),spacesQuery=useStorageSpaces(),mutation=useStorageMutation(),ownerScope=useRef(storageKey());
  const spaces=spacesQuery.data??[];
  const [chosenSpace,setSpaceId]=useState(''),[parentId,setParentId]=useState<string|null>(null),[view,setView]=useState('all'),[menuOpen,setMenuOpen]=useState(false);
  const spaceId=spaces.some(s=>s.id===chosenSpace)?chosenSpace:spaces[0]?.id??'';
  useEffect(()=>{if(!requestedFile){openedFile.current='';return;}if(!routeNode.data||openedFile.current===requestedFile)return;openedFile.current=requestedFile;setSpaceId(routeNode.data.space_id);setParentId(routeNode.data.parent_id);setCardEditor(routeNode.data);},[routeNode.data,requestedFile]);
  const listing=useStorageListing(spaceId,parentId,view),{nodes,breadcrumbs,canWrite,nextOffset}=listing;
  const [search,setSearch]=useState(''),[actionError,setError]=useState('');
  const error=actionError||spacesQuery.error?.message||listing.error?.message||'',loading=spacesQuery.isPending||!!spaceId&&listing.isPending;
  const [selected,setSelected]=useState<FileNode|null>(null),[preview,setPreview]=useState<FileNode|null>(null),[details,setDetails]=useState<FileNode|null>(null),[transfers,setTransfers]=useState<Transfer[]>([]),[destination,setDestination]=useState<{node:FileNode;copy:boolean}|null>(null);
  const [notice,setNotice]=useState('');
  const [uploadDragging,setUploadDragging]=useState(false),[draggedId,setDraggedId]=useState<string|null>(null),[dropTarget,setDropTarget]=useState<string|null>(null),[moving,setMoving]=useState(false);
  const draggedNode=useRef<FileNode|null>(null),dragDepth=useRef(0);
  function clearDrag(){draggedNode.current=null;dragDepth.current=0;setUploadDragging(false);setDraggedId(null);setDropTarget(null);}
  useEffect(()=>{const escape=(event:KeyboardEvent)=>{if(event.key==='Escape')clearDrag();};window.addEventListener('dragend',clearDrag);window.addEventListener('drop',clearDrag);window.addEventListener('blur',clearDrag);window.addEventListener('keydown',escape);return()=>{window.removeEventListener('dragend',clearDrag);window.removeEventListener('drop',clearDrag);window.removeEventListener('blur',clearDrag);window.removeEventListener('keydown',escape);};},[]);
  useEffect(()=>{clearDrag();},[spaceId,parentId,view]);
  function externalFiles(event:DragEvent<HTMLElement>){return !event.dataTransfer.types.includes(storageDragType)&&event.dataTransfer.types.includes('Files');}
  function startDrag(event:DragEvent<HTMLElement>,node:FileNode){
    if(!canWrite||view!=='all'||moving||node.state!=='ready'){event.preventDefault();return;}
    draggedNode.current=node;setDraggedId(node.id);setSelected(null);event.dataTransfer.effectAllowed='move';event.dataTransfer.setData(storageDragType,JSON.stringify({id:node.id,spaceId}));
  }
  function acceptsMove(target:string|null){const source=draggedNode.current;return !!source&&source.space_id===spaceId&&canWrite&&view==='all'&&!moving&&source.id!==target&&source.parent_id!==target;}
  function dragOverFolder(event:DragEvent<HTMLElement>,target:string|null){
    if(!event.dataTransfer.types.includes(storageDragType))return;
    event.preventDefault();event.stopPropagation();event.dataTransfer.dropEffect=acceptsMove(target)?'move':'none';setDropTarget(acceptsMove(target)?target??'root':null);
  }
  async function dropOnFolder(event:DragEvent<HTMLElement>,target:string|null){
    if(!event.dataTransfer.types.includes(storageDragType))return;
    event.preventDefault();event.stopPropagation();const source=draggedNode.current,allowed=acceptsMove(target);clearDrag();
    if(!source||!allowed)return;
    setMoving(true);await perform(async()=>{await storageApi(`/${source.id}`,'PATCH',{parentId:target});setNotice(`Перемещено: «${fileLabel(source)}»`);});setMoving(false);
  }
  function enterUploads(event:DragEvent<HTMLElement>){if(externalFiles(event)&&canWrite&&view==='all'&&!moving){event.preventDefault();dragDepth.current++;setUploadDragging(true);}}
  function leaveUploads(event:DragEvent<HTMLElement>){if(externalFiles(event)){dragDepth.current=Math.max(0,dragDepth.current-1);if(!dragDepth.current)setUploadDragging(false);}}
  function overUploads(event:DragEvent<HTMLElement>){if(externalFiles(event)){event.preventDefault();event.dataTransfer.dropEffect=canWrite&&view==='all'&&!moving?'copy':'none';}}
  function dropUploads(event:DragEvent<HTMLElement>){
    if(!externalFiles(event)){if(event.dataTransfer.types.includes(storageDragType))event.preventDefault();clearDrag();return;}
    event.preventDefault();const allowed=canWrite&&view==='all'&&!moving;clearDrag();
    if(allowed)void droppedFiles(event.dataTransfer).then(upload).catch(e=>setError(e.message));
  }
  const [dialog,setDialog]=useState<'folder'|'upload'|'confirm-upload'|null>(null),[pendingFiles,setPendingFiles]=useState<File[]>([]);
  const files=useRef<HTMLInputElement>(null),folders=useRef<HTMLInputElement>(null),active=useRef(true);
  const currentSpace=spaces.find(s=>s.id===spaceId),title=sections.find(s=>s.id===view)?.title??'Все файлы';
  useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  const load=(_quiet=false)=>listing.refetch();
  const refreshSpaces=()=>spacesQuery.refetch();
  useEffect(()=>{setSelected(null);},[spaceId,parentId,view]);
  useEffect(()=>{if(transfers.some(t=>t.state==='processing'&&nodes.some(n=>n.id===t.id&&n.state==='ready')))void refreshSpaces();setTransfers(previous=>previous.map(t=>t.state==='processing'&&nodes.some(n=>n.id===t.id&&n.state==='ready')?{...t,state:'done'}:t));},[nodes]);
  const statuses=useStorageTransferStatus(transfers);
  const settledTransfers=statuses.map(q=>q.data).filter((n):n is FileNode=>!!n&&['ready','error'].includes(n.state));
  const settledKey=settledTransfers.map(n=>`${n.id}:${n.state}`).join(',');
  useEffect(()=>{for(const n of settledTransfers){const t=transfersRef.current.find(t=>t.id===n.id);if(t?.state==='processing')updateTransfer({...t,state:n.state==='ready'?'done':'error'});}},[settledKey]);
  const completedTransferIds=transfers.filter(t=>t.state==='done').map(t=>t.id).join(',');
  useEffect(()=>{if(completedTransferIds)void client.invalidateQueries({queryKey:storageKey()});},[completedTransferIds,client]);
  function select(v:string){setView(v);setParentId(null);setMenuOpen(false);setSearch('');}
  async function perform(run:()=>Promise<unknown>){try{setError('');await mutation.mutateAsync(run);setSelected(null);}catch(e){setError((e as Error).message);}}
  async function loadMore(){if(listing.hasNextPage&&!listing.isFetchingNextPage)await listing.fetchNextPage();}
  function updateTransfer(t:Transfer){transfersRef.current=transfersRef.current.some(x=>x.id===t.id)?transfersRef.current.map(x=>x.id===t.id?t:x):[...transfersRef.current,t];if(active.current)setTransfers(old=>{const exists=old.some(item=>item.id===t.id);return exists?old.map(item=>item.id===t.id?t:item):[...old,t];});else if(t.state!=='uploading')void client.invalidateQueries({queryKey:ownerScope.current});}
  async function upload(list:FileList|File[]|null,confirmed=false){if(!list?.length)return;setError('');
    const items=Array.from(list);if(files.current)files.current.value='';if(folders.current)folders.current.value='';
    if(items.length>1&&!confirmed){setPendingFiles(items);setDialog('confirm-upload');return;}
    setDialog(null);
    const directories=new Map<string,string>();
    for(const file of items){if(!active.current)return;try{
      let target=parentId;const relative=file.webkitRelativePath.split('/').slice(0,-1);let path='';
      for(const name of relative){path+=`/${name}`;if(directories.has(path)){target=directories.get(path)!;continue;}
        let folder:FileNode;try{folder=await storageApi<FileNode>('','POST',{spaceId,parentId:target,name,directory:true});}catch(e){const listing=await storageApi<{nodes:FileNode[]}>(`?${new URLSearchParams({spaceId,...(target?{parentId:target}:{})})}`);const found=listing.nodes.find(n=>n.name===name&&n.directory);if(!found)throw e;folder=found;}directories.set(path,folder.id);target=folder.id;}
      // Limit active uploads to two; larger queues wait without reading files into memory.
      while(active.current&&transfersRef.current.filter(t=>t.state==='uploading').length>=2)await new Promise(r=>setTimeout(r,300));
      if(!active.current)return;
      await uploadFile(file,spaceId,target,t=>{const old=transfersRef.current;transfersRef.current=old.some(x=>x.id===t.id)?old.map(x=>x.id===t.id?t:x):[...old,t];updateTransfer(t);});
    }catch(e){setError((e as Error).message);}}
    void load(true);if(files.current)files.current.value='';if(folders.current)folders.current.value='';
  }
  const transfersRef=useRef<Transfer[]>([]);
  function open(n:FileNode){if(n.directory){setParentId(n.id);setView('all');setSearch('');}else if(n.state==='ready'){setPreview(n);}}
  async function action(n:FileNode,kind:string){
    if(kind==='download'){
      setError('');
      try{await downloadOriginal(n.id);}
      catch(error){setError((error as Error).message);}
      return;
    }
    if(kind==='card'){setCardEditor(n);return;}
    if(kind==='playlist'){setFolderPlaylist(n);return;}
    if(['rename','trash','purge'].includes(kind)){setFileAction({node:n,kind});return;}
    if(kind==='move'||kind==='copy'){setSelected(null);setDestination({node:n,copy:kind==='copy'});}
    if(kind==='restore')await perform(()=>storageApi(`/${n.id}/restore`,'POST'));
    if(kind==='retry')await perform(()=>storageApi(`/${n.id}/retry`,'POST'));
    if(kind==='details'){setDetails(n);setSelected(null);}
  }
  const uploadBytes=transfers.reduce((sum,t)=>sum+Math.max(1,t.size),0);
  const uploadProgress=uploadBytes?Math.round(transfers.reduce((sum,t)=>sum+Math.max(1,t.size)*t.progress,0)/uploadBytes):0;
  const activeUploads=transfers.filter(t=>t.state==='uploading').length,processingUploads=transfers.filter(t=>t.state==='processing').length;
  const completedUploads=transfers.filter(t=>t.state==='done').length;
  const uploadLabel=activeUploads?`Загружается: ${activeUploads}`:processingUploads?`Обработка: ${processingUploads}`:transfers.some(t=>t.state==='error')?'Есть ошибки загрузки':transfers.some(t=>t.state==='paused')?'Загрузка приостановлена':`Загружено: ${completedUploads}`;
  const backgroundFiles=nodes.filter(n=>['copying','processing'].includes(n.state)&&!transfers.some(t=>t.id===n.id)).length;
  const visible=nodes.filter(n=>`${fileLabel(n)} ${n.name}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  return <>
    {menuOpen&&<Button className="ss-backdrop" aria-label="Закрыть меню хранилища" onClick={()=>setMenuOpen(false)}/>}
    <aside className={`ss-sidebar ${menuOpen?'open':''}`} aria-label="Меню хранилища">
      <div className="ss-brand"><span className="ss-brand-mark"><Folder size={22}/></span>Файлы<Button className="ss-menu-close ss-icon-button" aria-label="Закрыть меню" onClick={()=>setMenuOpen(false)}><X size={20}/></Button></div>
      <div><p className="ss-side-label">Навигация</p><nav className="ss-nav-list" aria-label="Разделы хранилища">{sections.map(item=><Button key={item.id} className={`ss-nav ${view===item.id?'active':''}`} onClick={()=>select(item.id)}><item.icon size={18}/>{item.title}</Button>)}</nav></div>
      <div><p className="ss-side-label">Хранилища</p><div className="ss-nav-list">{spaces.map(s=><Button key={s.id} className={`ss-storage ${spaceId===s.id?'active':''}`} aria-label={`${s.name}: ${diskUsage(s).label}`} onClick={()=>{setSpaceId(s.id);select('all');}}><HardDrive size={18}/><span className="ss-storage-info"><span className="ss-storage-name">{s.name}</span><span className="ss-storage-sub">{diskUsage(s).label}</span><span className={`ss-storage-meter ${s.online===false?'unavailable':''}`} role={diskUsage(s).percent===null?undefined:'meter'} aria-label={`Заполненность хранилища ${s.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={diskUsage(s).percent??undefined} aria-valuetext={diskUsage(s).label}><i style={{width:`${diskUsage(s).percent??0}%`}}/></span></span></Button>)}</div></div>
      <StoragePlaylists/>
    </aside>
    <main className={`ss-main ${uploadDragging?'ss-upload-dragging':''}`} onDragEnter={enterUploads} onDragLeave={leaveUploads} onDragOver={overUploads} onDrop={dropUploads}>
      {uploadDragging&&<div className="ss-drop-hint" role="status"><div><Upload size={24}/><strong>Отпустите файлы для загрузки</strong><span>В папку «{breadcrumbs.at(-1)?.name??currentSpace?.name}»</span></div></div>}
      <div className="ss-workspace">
      <header className="ss-topbar"><Button className="ss-icon-button ss-menu-toggle" aria-label="Открыть меню хранилища" onClick={()=>setMenuOpen(true)}><Menu size={20}/></Button>
        <div className="ss-search"><Search size={18}/><input type="search" placeholder="Поиск в текущем списке" aria-label="Поиск файлов" value={search} onChange={e=>setSearch(e.target.value)}/></div>
        <div className="ss-top-actions"><Button className="ss-icon-button" aria-label="Обновить файлы" onClick={()=>{void load();void refreshSpaces();}}><RefreshCw size={18}/></Button><Button type="button" className="ss-icon-button ss-create-folder" aria-label="Новая папка" disabled={!canWrite||view!=='all'} onClick={()=>setDialog('folder')}><FolderPlus size={18}/><span className="ss-tooltip" aria-hidden="true">Создать папку</span></Button><Button className="ss-primary-button" disabled={!canWrite||view==='trash'} onClick={()=>setDialog('upload')}><Upload size={16}/><span>Загрузить</span></Button></div>
        <input type="file" multiple hidden ref={files} onChange={e=>void upload(e.target.files)}/><input type="file" multiple hidden ref={folders} {...{webkitdirectory:''}} onChange={e=>void upload(e.target.files)}/>
      </header>
      <div className="ss-heading"><h1>{title}</h1><div className="ss-heading-right">
        {(error||notice||transfers.length>0||backgroundFiles>0)&&<section className="ss-activity" aria-label="Уведомления хранилища">
          {error&&<div className="ss-activity-message ss-activity-error" role="alert"><span>{error}</span><Button onClick={()=>setError('')} aria-label="Закрыть ошибку"><X size={15}/></Button></div>}
          {notice&&<div className="ss-activity-message" role="status"><CheckCheck size={16}/><span>{notice}</span><Button onClick={()=>setNotice('')} aria-label="Скрыть уведомление"><X size={15}/></Button></div>}
          {backgroundFiles>0&&<div className="ss-activity-message" role="status"><RefreshCw size={15}/><span>Обработка файлов: {backgroundFiles}</span></div>}
          {!!transfers.length&&<details className="ss-upload-panel"><summary><Upload size={16}/><span>{uploadLabel}</span><progress aria-label="Общий прогресс загрузки" max={100} value={uploadProgress}/><small>{uploadProgress}%</small><ChevronDown size={15} className="ss-upload-chevron"/></summary><div className="ss-transfers" aria-label="Загрузки">{transfers.map(t=><div className="ss-transfer-row" key={t.id}><span className="ss-transfer-name" title={t.name}>{t.name}</span><progress aria-label={`Загрузка ${t.name}`} max={100} value={t.progress}/><span>{t.state==='done'?'Готово':t.state==='processing'?'Обработка…':t.state==='error'?'Ошибка':t.state==='paused'?'Пауза':`${t.progress}%`}</span>{t.state==='uploading'?<Button aria-label="Приостановить загрузку" onClick={()=>{void t.upload.abort();t.state='paused';updateTransfer({...t});}}><Pause size={16}/></Button>:['paused','error'].includes(t.state)?<Button aria-label="Продолжить загрузку" onClick={()=>{t.state='uploading';updateTransfer({...t});if(t.progress===100){void storageApi(`/${t.id}/retry`,'POST').then(()=>updateTransfer({...t,state:'processing'})).catch(e=>setError(e.message));}else t.upload.start();}}><Play size={16}/></Button>:null}{t.state!=='done'&&<Button aria-label="Отменить загрузку" onClick={()=>void perform(async()=>{await t.upload.abort();await storageApi(`/${t.id}`,'DELETE');transfersRef.current=transfersRef.current.filter(x=>x.id!==t.id);setTransfers(old=>old.filter(x=>x.id!==t.id));})}><X size={16}/></Button>}</div>)}{completedUploads>0&&<Button className="ss-clear-transfers" onClick={()=>{transfersRef.current=transfersRef.current.filter(t=>t.state!=='done');setTransfers(old=>old.filter(t=>t.state!=='done'));}}>Очистить завершённые</Button>}</div></details>}
        </section>}

      </div></div>
      <nav className="ss-breadcrumbs" aria-label="Путь к папке"><Button className={dropTarget==='root'?'ss-drop-target':''} onDragOver={e=>dragOverFolder(e,null)} onDragLeave={()=>setDropTarget(null)} onDrop={e=>void dropOnFolder(e,null)} onClick={()=>{setParentId(null);setView('all');}}>{currentSpace?.name}</Button>{breadcrumbs.map(p=><span key={p.id}><ChevronRight size={14}/><Button className={dropTarget===p.id?'ss-drop-target':''} onDragOver={e=>dragOverFolder(e,p.id)} onDragLeave={()=>setDropTarget(null)} onDrop={e=>void dropOnFolder(e,p.id)} onClick={()=>{setParentId(p.id);setView('all');}}>{p.name}</Button></span>)}</nav>
      <section className="ss-card ss-files-card" aria-label="Файлы"><div className="ss-table-head"><span>Название</span><span>Изменён</span><span>Размер</span><span/></div>
        {visible.map(n=><div className={`ss-file-row ${dropTarget===n.id?'ss-drop-target':''} ${draggedId===n.id?'ss-drag-source':''}`} key={n.id} onDragOver={n.directory&&n.state==='ready'?e=>dragOverFolder(e,n.id):undefined} onDragLeave={n.directory?e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDropTarget(null);}:undefined} onDrop={n.directory&&n.state==='ready'?e=>void dropOnFolder(e,n.id):undefined}>
          <Button className="ss-file-name" draggable={canWrite&&view==='all'&&!moving&&n.state==='ready'} onDragStart={e=>startDrag(e,n)} onDragEnd={clearDrag} onClick={()=>open(n)} disabled={n.state!=='ready'||view==='trash'}><StorageFileIcon file={n}/><span title={fileLabel(n)}>{fileLabel(n)}<small>{n.state==='uploading'?'Ожидает загрузки':n.state==='processing'?'Обработка…':n.state==='copying'?'Копирование…':n.state==='error'?'Ошибка обработки':''}</small></span></Button>
          <span className="ss-file-date">{new Date(n.updated_at).toLocaleDateString()}</span><span className="ss-file-size">{n.directory?'—':size(n.size)}</span>
          <div className="ss-row-actions"><Button aria-label={n.favorite?'Убрать из избранного':'В избранное'} className={`ss-icon-button ${n.favorite?'ss-starred':''}`} onClick={()=>void perform(()=>storageApi(`/${n.id}/favorite`,'POST',{favorite:!n.favorite}))}><Star size={16}/></Button><ActionMenu label={`Действия: ${fileLabel(n)}`} icon={<MoreHorizontal size={18}/>} triggerClassName="ss-icon-button" className="ss-aria-actions" items={(n.state==='error'?[['retry','Повторить операцию'],[view==='trash'?'purge':'trash',view==='trash'?'Удалить навсегда':'В корзину']]:view==='trash'?[['restore','Восстановить'],['purge','Удалить навсегда']]:[...(n.directory?[['playlist','Папка как плейлист']]:[...(n.state==='ready'?[['download','Скачать']]:[]),['card','Карточка файла']]),['details','Сведения'],['rename','Переименовать'],['move','Переместить'],['copy','Копировать'],['trash','В корзину']]).map(([id,label])=>({id,label,action:()=>void action(n,id)}))}/></div>
        </div>)}
        {!visible.length&&<div className="ss-empty"><Folder size={42}/><h2>{loading?'Загружаем файлы…':!spaces.length?'Нет подключённых хранилищ':search?'Ничего не найдено':view==='trash'?'Корзина пуста':view==='favorites'?'Пока нет избранных файлов':view==='recent'?'Пока нет недавних файлов':'В этой папке пока пусто'}</h2></div>}
      {nextOffset!==null&&<Button className="ss-soft-button" onClick={()=>void loadMore()}>Показать ещё</Button>}</section>

    </div></main>
    {fileAction&&<FileActionDialog node={fileAction.node} kind={fileAction.kind} close={()=>setFileAction(null)} apply={async name=>{const {node,kind}=fileAction;await mutation.mutateAsync(()=>storageApi(`/${node.id}${kind==='purge'?'/purge':''}`,kind==='rename'?'PATCH':kind==='purge'?'POST':'DELETE',kind==='rename'?{name}:undefined));setFileAction(null);}}/>}
    {dialog==='folder'&&<CreateFolder spaceId={spaceId} parentId={parentId} close={()=>setDialog(null)} created={()=>{setDialog(current=>current==='folder'?null:current);setNotice('Папка создана');}}/>}
    {dialog==='upload'&&<UploadDialog close={()=>setDialog(null)} chooseFiles={()=>files.current?.click()} chooseFolder={()=>folders.current?.click()} drop={data=>void droppedFiles(data).then(upload).catch(e=>setError(e.message))}/>}
    {dialog==='confirm-upload'&&<StorageDialog title="Загрузить" close={()=>{setDialog(null);setPendingFiles([]);}}><div className="ss-upload-summary"><strong>{pendingFiles.length} файлов · {size(pendingFiles.reduce((sum,f)=>sum+f.size,0))}</strong><span>Место: {currentSpace?.name}{breadcrumbs.map(p=>' / '+p.name).join('')}</span></div><p className="ss-modal-note">Структура папок сохранится. Существующие файлы не будут перезаписаны.</p><div className="ss-modal-footer"><Button className="ss-soft-button" onClick={()=>{setDialog(null);setPendingFiles([]);}}>Отмена</Button><Button className="ss-primary-button" onClick={()=>{const items=pendingFiles;setPendingFiles([]);void upload(items,true);}}>Начать загрузку</Button></div></StorageDialog>}
    {cardEditor&&<StorageCardEditor file={cardEditor} close={()=>{setCardEditor(null);if(requestedFile)void navigate({to:'/storage',search:{},replace:true});}}/>}
    {folderPlaylist&&<FolderPlaylist file={folderPlaylist} close={()=>setFolderPlaylist(null)}/>}
    {preview&&<Preview file={preview} close={()=>setPreview(null)}/>}
    {details&&<FileDetails file={details} close={()=>setDetails(null)}/>}
    {destination&&<Destination spaceId={spaceId} node={destination.node} copy={destination.copy} close={()=>setDestination(null)} done={()=>setDestination(null)}/>}
  </>;
}
async function downloadOriginal(fileId:string){
  const url=`/api/storage/content/${fileId}?download=1`;
  let response:Response;
  try{
    response=await profileFetch(url,{method:'HEAD',credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(15000)});
  }catch{
    throw new StorageError('Не удалось проверить доступ к файлу. Попробуйте ещё раз.',0);
  }
  if(response.status===401)throw new StorageError('Сессия недействительна. Войдите снова, чтобы скачать файл.',401);
  if(!response.ok)throw new StorageError(response.status===403?'У вас нет доступа к этому файлу.':'Файл сейчас недоступен для скачивания. Попробуйте ещё раз.',response.status);
  window.location.assign(profileContentUrl(url));
}
function DownloadOriginal({fileId}:{fileId:string}){
  const [checking,setChecking]=useState(false);
  const [error,setError]=useState<StorageError|null>(null);
  async function download(){
    setChecking(true);
    setError(null);
    try{await downloadOriginal(fileId);}
    catch(error){setError(error as StorageError);}
    finally{setChecking(false);}
  }
  return <><Button type="button" className="ss-soft-button" disabled={checking} onClick={()=>void download()}><Download size={17}/>{checking?'Проверяем доступ…':'Скачать оригинал'}</Button>
    {error&&<p role="alert">{error.message}</p>}
    {error?.status===401&&<Button type="button" className="ss-soft-button" onClick={()=>window.dispatchEvent(new Event('beacon:unauthorized'))}>Войти снова</Button>}</>;
}
function Preview({file,close}:{file:FileNode;close:()=>void}){
  const url=`/api/storage/content/${file.id}`;
  const textQuery=useQuery({queryKey:[...storageKey(),'text',file.id],enabled:file.mime==='text/plain',queryFn:async({signal})=>{const r=await profileFetch(url,{headers:{Range:'bytes=0-1048575'},signal});if(!r.ok)throw new Error('Не удалось загрузить текст');return r.text();}}),text=textQuery.error?'Не удалось загрузить текст':textQuery.data??'';
  return <OverlayDialog backdropClassName="ss-modal-backdrop" className="ss-modal ss-preview" title={file.name} close={close}><Button className="ss-modal-close" aria-label="Закрыть просмотр" onClick={close}><X/></Button><h2>{file.name}</h2>{file.mime.startsWith('image/')?<img src={profileContentUrl(url)} alt={file.name}/>:(file.mime.startsWith('video/')||file.mime.startsWith('audio/'))?<StorageCardPreview file={file}/>:file.mime==='application/pdf'?<iframe title={file.name} src={profileContentUrl(url)}/>:file.mime==='text/plain'?<pre>{text}</pre>:<p>Предпросмотр этого формата недоступен.</p>}<DownloadOriginal fileId={file.id}/></OverlayDialog>;
}
function FileDetails({file,close}:{file:FileNode;close:()=>void}){
 const query=useStorageNode(file.id),mutation=useStorageMutation(),details=query.data??file;
 return <OverlayDialog backdropClassName="ss-modal-backdrop" className="ss-modal" title="Сведения о файле" close={close}><Button className="ss-modal-close" aria-label="Закрыть" onClick={close}><X/></Button><h2>{fileLabel(details)}</h2><p>UUID: <code>{details.id}</code></p><p>{details.directory?'Папка':size(details.size)}</p>{(query.error||mutation.error)&&<p role="alert">{(query.error||mutation.error)?.message}</p>}{!details.directory&&<><p>SHA-256: {details.sha256??(details.hash_state==='queued'?'Рассчитывается…':'Не рассчитан')}</p><Button className="ss-soft-button" disabled={mutation.isPending} onClick={()=>mutation.mutate(()=>storageApi(`/${details.id}/hash`,'POST'))}>Рассчитать SHA-256</Button></>}</OverlayDialog>;
}
function Destination({spaceId,node,copy,close,done}:{spaceId:string;node:FileNode;copy:boolean;close:()=>void;done:()=>void}){
 const [parent,setParent]=useState<string|null>(null),[name,setName]=useState(node.name),[error,setError]=useState('');
 const listing=useStorageListing(spaceId,parent),mutation=useStorageMutation(),folders=listing.nodes.filter(n=>n.directory&&n.id!==node.id),crumbs=listing.breadcrumbs;
 return <OverlayDialog backdropClassName="ss-modal-backdrop" className="ss-modal" title={copy?"Копирование":"Перемещение"} close={close}><Button className="ss-modal-close" aria-label="Закрыть" onClick={close}><X/></Button><h2>{copy?'Копировать':'Переместить'} «{fileLabel(node)}»</h2><nav className="ss-breadcrumbs"><Button onClick={()=>setParent(null)}>Корень</Button>{crumbs.map(p=><Button key={p.id} onClick={()=>setParent(p.id)}>{p.name}</Button>)}</nav>{folders.map(f=><Button className="ss-nav" key={f.id} onClick={()=>setParent(f.id)}><Folder size={18}/>{fileLabel(f)}</Button>)}{listing.hasNextPage&&<Button onClick={()=>void listing.fetchNextPage()}>Ещё папки</Button>}{copy&&<label>Название копии<input value={name} onChange={e=>setName(e.target.value)}/></label>}{(error||listing.error)&&<p role="alert">{error||listing.error?.message}</p>}<Button className="ss-primary-button" disabled={mutation.isPending||listing.isPending||!!listing.error} onClick={()=>void mutation.mutateAsync(()=>storageApi(`/${node.id}${copy?'/copy':''}`,copy?'POST':'PATCH',{parentId:parent,name})).then(done).catch(e=>setError(e.message))}>Выбрать эту папку</Button></OverlayDialog>;
}
async function droppedFiles(data:DataTransfer):Promise<File[]>{
 const result:File[]=[];
 async function visit(entry:FileSystemEntry,prefix=''):Promise<void>{
  if(entry.isFile){const file=await new Promise<File>((resolve,reject)=>(entry as FileSystemFileEntry).file(resolve,reject));if(prefix)Object.defineProperty(file,'webkitRelativePath',{value:`${prefix}${file.name}`});result.push(file);}
  else if(entry.isDirectory){const reader=(entry as FileSystemDirectoryEntry).createReader();for(;;){const entries=await new Promise<FileSystemEntry[]>((resolve,reject)=>reader.readEntries(resolve,reject));if(!entries.length)break;for(const child of entries)await visit(child,`${prefix}${entry.name}/`);}}
 }
 const entries=Array.from(data.items).map(item=>item.webkitGetAsEntry?.()).filter((entry):entry is FileSystemEntry=>!!entry);
 if(entries.length){for(const entry of entries)await visit(entry);return result;}return Array.from(data.files);
}
// Dialog layout follows Storage Space's compact forms and upload dropzone.
function StorageDialog({title,children,close}:{title:string;children:ReactNode;close:()=>void}){
 return <OverlayDialog backdropClassName="ss-modal-backdrop" className="ss-action-modal" title={title} close={close}><header className="ss-modal-header"><h2>{title}</h2><Button type="button" className="ss-dialog-close" aria-label="Закрыть" onClick={close}><X size={20}/></Button></header>{children}</OverlayDialog>;
}
function CreateFolder({spaceId,parentId,close,created}:{spaceId:string;parentId:string|null;close:()=>void;created:()=>void}){
 const form=useForm({defaultValues:{name:''}}),mutation=useStorageMutation(),name=form.watch('name');
 return <StorageDialog title="Новая папка" close={close}><Form onSubmit={form.handleSubmit(async({name})=>{try{await mutation.mutateAsync(()=>storageApi('','POST',{spaceId,parentId,name:name.trim(),directory:true}));created();}catch{form.setFocus('name');}})}><label className="ss-field" htmlFor="ss-folder-name">Название папки</label><input {...form.register('name',{required:true,validate:value=>!!value.trim(),maxLength:240})} id="ss-folder-name" className="ss-text-field" placeholder="Например, Материалы" autoFocus maxLength={240} disabled={mutation.isPending}/>{mutation.error&&<p className="ss-form-error" role="alert">{mutation.error.message}</p>}<div className="ss-modal-footer"><Button type="button" className="ss-soft-button" onClick={close}>Отмена</Button><Button type="submit" className="ss-primary-button" disabled={mutation.isPending||!name.trim()}>{mutation.isPending?'Создаём…':'Создать'}</Button></div></Form></StorageDialog>;
}
function UploadDialog({close,chooseFiles,chooseFolder,drop}:{close:()=>void;chooseFiles:()=>void;chooseFolder:()=>void;drop:(data:DataTransfer)=>void}){
 const [dragging,setDragging]=useState(false);
 return <StorageDialog title="Загрузить" close={close}><div className={`ss-dropzone ${dragging?'drag-over':''}`} onDragOver={e=>{e.preventDefault();setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={e=>{e.preventDefault();setDragging(false);drop(e.dataTransfer);}}><Upload size={32}/><strong>Перетащите файлы или папку сюда</strong><p>или выберите на устройстве</p><div className="ss-upload-choices"><Button type="button" className="ss-soft-button" onClick={chooseFiles}>Выбрать файлы</Button><Button type="button" className="ss-soft-button" onClick={chooseFolder}>Выбрать папку</Button></div></div><p className="ss-modal-note">До 1 ТБ на файл. После выбора загрузка продолжится в фоне. Новые файлы добавятся в очередь.</p></StorageDialog>;
}

function FileActionDialog({node,kind,close,apply}:{node:FileNode;kind:string;close:()=>void;apply:(name:string)=>Promise<void>}) {
 const [name,setName]=useState(node.name),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const title=kind==='rename'?'Переименовать':kind==='trash'?'В корзину':'Удалить навсегда';
 return <StorageDialog title={title} close={close}><Form onSubmit={async event=>{event.preventDefault();if(busy)return;setBusy(true);try{await apply(name.trim());}catch(e){setError((e as Error).message);}finally{setBusy(false);}}}>
 {kind==='rename'?<label className="ss-field">Новое название<input autoFocus required maxLength={240} value={name} onChange={event=>setName(event.target.value)}/></label>:<p>{kind==='purge'?`Удалить «${fileLabel(node)}» без возможности восстановления?`:`Переместить «${fileLabel(node)}» в корзину?`}</p>}
 {error&&<p role="alert">{error}</p>}<div className="ss-modal-footer"><Button type="button" className="ss-soft-button" onClick={close}>Отмена</Button><Button type="submit" className="ss-primary-button" disabled={busy||(kind==='rename'&&!name.trim())}>{title}</Button></div></Form></StorageDialog>;
}
