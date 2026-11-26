import {useState} from 'react';
import {ErrorMessage,Field,useData,type Row} from './core';

export function PublicationAudience({name='group_id',initial='',empty='请选择群组或部门全员',required=true}:{
  name?:string;initial?:string;empty?:string;required?:boolean;
}){
  const groups=useData<{groups:Row[]}>('/reports/groups');
  const [selected,setSelected]=useState(initial);
  const choices=groups.data?.groups||[];
  const value=choices.some(group=>group.id===selected)?selected:'';
  return <>
    <ErrorMessage error={groups.error}/>
    <Field label="受众"><select name={name} value={value} required={required} onChange={event=>setSelected(event.target.value)}>
      <option value="">{groups.isPending?'正在读取群组…':empty}</option>
      {choices.map(group=><option key={group.id} value={group.id}>{group.name}</option>)}
    </select></Field>
  </>;
}
