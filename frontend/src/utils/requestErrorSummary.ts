import { isAxiosError } from 'axios';

/**
 * Безопасная для лога сводка ошибки запроса к backend: статус, код, метод, адрес и сообщение.
 *
 * Сама ошибка Axios в лог не идёт — в её `config.headers` лежат заголовки авторизации
 * (`Authorization: Bearer …`, на сервере ещё `Cookie: sessionid=…`): `console.error(error)` на
 * сервере записал бы действующий JWT или сессию в лог контейнера, а `console.warn(error)` в
 * браузере вывел бы токен в консоль. Модуль без зависимостей от Next: общий для сервера
 * (server-auth) и клиента.
 */
export function describeRequestError(error: unknown): Record<string, unknown> {
  if (isAxiosError(error)) {
    return {
      name: error.name,
      code: error.code,
      status: error.response?.status,
      method: error.config?.method?.toUpperCase(),
      // Адрес backend: по нему видно, ушёл запрос на INTERNAL_API_URL или на публичный
      baseURL: error.config?.baseURL,
      url: error.config?.url,
      message: error.message,
    };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { error: typeof error };
}
