# Эксплуатация технического выпуска

Команды рассчитаны на отдельное размещение в /opt/reklamny-shturman. При другом пути замените его в командах. Границы текущей версии приведены в docs/REVIEW_SCOPE.md.

Команды выполняются в Linux с Docker Compose и Python 3.11+. Для своего размещения замените каталог. Не применяйте общую очистку Docker и не останавливайте соседние проекты.

## Проверка состояния

```sh
docker compose --project-directory /opt/reklamny-shturman ps
curl --fail http://127.0.0.1:3100/api/health
docker compose --project-directory /opt/reklamny-shturman logs --tail 50 app worker
```

Ожидаются здоровые app, worker, db и {"status":"ok"}. Это не доказательство доступа к Яндексу или рекламных результатов. Логи и настройки могут содержать личные данные; не публикуйте их целиком.

## Резервная копия

Сначала проверьте свободное место. Команды рассчитаны на штатную базу shturman и администратора shturman из SETUP.md. Другие имена задаются в команде явно.

```sh
set -eu
cd /opt/reklamny-shturman
umask 077
mkdir -p backups
backup_file="backups/shturman-$(date -u +%Y%m%dT%H%M%SZ).dump"
test ! -e "$backup_file"
docker compose exec -T db pg_dump -U shturman -d shturman -Fc > "$backup_file"
test -s "$backup_file"
```

Код pg_dump должен быть 0. Непустой файл сам по себе не доказывает восстановимость. Отдельно сохраните закрытую .env в защищённом месте: без прежнего ключа шифрования разрешения Яндекса не восстановить. Файл копии содержит личные данные; в Git его не добавляют. Регулярное расписание и внешнее хранилище пока не настроены.

## Проверка восстановления отдельно от приложения

Блок ниже не подключает приложение и не использует рабочую PostgreSQL. Укажите существующий файл вместо /absolute/path/database.dump. Используется тот же закреплённый PostgreSQL 17, что в проекте; --pull=never запрещает незаметную замену образа. Порты и сеть контейнера наружу не открываются.

```sh
set -eu
restore_dump=/absolute/path/database.dump
test -s "$restore_dump"
restore_id=$(python3 -c 'import secrets; print(secrets.token_hex(8))')
restore_name="shturman-restore-$restore_id"
restore_password=$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')
restore_image='postgres:17-alpine@sha256:a77aa70e641402a21411b92b721c58d10f23b50ae5fdd2333efd22d166e1e5f7'
restore_container=$(docker run -d --pull=never --name "$restore_name" --label "shturman.restore=$restore_id" --network none --memory 384m --cpus 1 --pids-limit 128 -e POSTGRES_USER=shturman -e "POSTGRES_PASSWORD=$restore_password" -e POSTGRES_DB=shturman_restore_test "$restore_image")
unset restore_password
restore_ready=0
for attempt in $(seq 1 90); do
  if docker exec "$restore_container" pg_isready -U shturman -d shturman_restore_test >/dev/null 2>&1; then restore_ready=1; break; fi
  sleep 0.5
done
test "$restore_ready" = 1
printf '%s\n' 'CREATE ROLE shturman_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;' | docker exec -i "$restore_container" psql -U shturman -d shturman_restore_test -v ON_ERROR_STOP=1
docker exec -i "$restore_container" pg_restore --exit-on-error -U shturman -d shturman_restore_test < "$restore_dump"
docker exec "$restore_container" psql -U shturman -d shturman_restore_test -At -v ON_ERROR_STOP=1 -c "SELECT json_build_object('migrations',(SELECT count(*) FROM schema_migrations),'tables',(SELECT count(*) FROM pg_tables WHERE schemaname='public'));"
test "$(docker inspect --format '{{ index .Config.Labels "shturman.restore" }}' "$restore_container")" = "$restore_id"
test "$(docker inspect --format '{{.Name}}' "$restore_container")" = "/$restore_name"
docker rm -f -v "$restore_container"
```

Для текущей схемы ожидается 52 изменения и 80 таблиц. Любая ошибка останавливает блок; контейнер с ошибкой остаётся для разбора, его имя начинается с shturman-restore-. Не продолжайте команды после ошибки вслепую. Другие роли владельцев в собственной базе нужно создать отдельно до восстановления; не удаляйте ошибки прав из вывода.

Это проверка восстановления структуры и выполнения команд. Для сверки данных сравните содержимое таблиц с согласованным снимком исходной базы. Рабочую базу для проверки не перезаписывайте.

## Обновление и закрытые настройки

1. Сохраните копию базы, прежнюю .env, compose.yaml, точный исходный коммит и имя работающего образа.
2. Соберите новый отдельный образ по docs/SETUP.md. Сборка не обновляет рабочую базу. Перед изменением рабочей структуры остановите только свои app и worker: `docker compose --project-directory /opt/reklamny-shturman stop app worker`. Это короткий перерыв доступности; PostgreSQL и соседние службы продолжают работать.
3. До запуска нового обработчика примените изменения базы из нового образа: `docker compose --project-directory /opt/reklamny-shturman run --rm --no-deps app node --import tsx scripts/migrate.ts`. Сначала убедитесь, что Compose указывает новый образ. Ошибка означает остановку обновления.
4. Пересоздайте только свои службы: `docker compose --project-directory /opt/reklamny-shturman up -d --no-deps --force-recreate app worker`. Проверьте здоровье, полный список изменений базы и пользовательский вход.

Замена приложений Яндекса выполняется параметрами .env без правки кода; адреса возврата указаны в docs/YANDEX_SETUP.md и docs/YANDEX_LOGIN_REGISTRATION.md. После смены настроек пересоздаются только app и worker. Ключ шифрования нельзя просто заменить: перенос существующих зашифрованных разрешений на другой ключ пока не реализован.

Возврат старого образа допустим только при совместимой структуре базы. Автоматический откат SQL назад не реализован. Не восстанавливайте старую копию поверх работающего приложения; сначала отдельное восстановление и проверка, затем согласованное переключение. Если позднее появились реальные расходы, смена образа не возвращает деньги и не останавливает рекламу в Яндексе.

## Место на диске

Проверяемая очистка собственных старых образов: scripts/cleanup-project-images.py. Сначала --write-plan, изучение точных тегов, затем --apply-plan этого же файла. Текущие и резервные образы не удалять. Тестовые данные удаляются только по docs/TESTING.md; неудачные проверки сохраняются для разбора.
