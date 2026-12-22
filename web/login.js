const form = document.querySelector('#login');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const response = await fetch('/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.fromEntries(new FormData(form))),
  });
  if (response.ok) location.reload();
  else form.querySelector('.error').textContent = (await response.json()).error;
});
