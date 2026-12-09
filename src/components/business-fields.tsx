import type { BusinessDescriptionValues } from "../lib/business-description";

export function BusinessFields({ values }: { values?: BusinessDescriptionValues }) {
  return <>
    <label>Название бизнеса<input name="name" defaultValue={values?.name} required minLength={2} maxLength={120} autoComplete="organization"/></label>
    <label>Какие услуги вы предлагаете<textarea name="services" defaultValue={values?.services} required minLength={5} maxLength={2000} placeholder="Например: маникюр, покрытие и уход за руками"/></label>
    <label>Город и район обслуживания<input name="city" defaultValue={values?.city} required minLength={2} maxLength={120}/></label>
    <label>Сайт для обращений<input name="website" defaultValue={values?.website} type="url" required maxLength={2048} placeholder="https://"/></label>
    <label>Что предложите новым клиентам<textarea name="offer" defaultValue={values?.offer} required minLength={5} maxLength={2000} placeholder="Укажите реальные условия: услугу, цену или преимущество"/></label>
  </>;
}
